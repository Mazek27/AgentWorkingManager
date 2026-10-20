import {
  type CustomField,
  type FieldFilterClause,
  type FieldType,
  type FieldValue,
  formatFieldValue,
  GROUPABLE_FIELD_TYPES,
  isChoiceFieldType,
  isFieldDate,
  parseFieldValue,
} from '@awm/shared';
import { and, eq, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { Db } from '../db/index.js';
import { customFields, taskFieldValues, tasks } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';

// Custom field values on tasks (CONTRACT "Custom fields"): decoding, resolving inputs, diffing / writing rows, the
// `fields` list filter and the display / portable forms. Read helpers take the db so task-queries can use them.

type ValueRow = Pick<typeof taskFieldValues.$inferSelect, 'valueText' | 'valueNum' | 'valueJson'>;

/** A stored row as a value of a `type` field (null for an empty / mismatched row). */
export function decodeFieldValue(type: FieldType, row: ValueRow): FieldValue | null {
  switch (type) {
    case 'number':
      return row.valueNum;
    case 'boolean':
      return row.valueNum === null ? null : row.valueNum !== 0;
    case 'multi_choice':
      return row.valueJson && row.valueJson.length > 0 ? row.valueJson : null;
    default:
      return row.valueText;
  }
}

/** The value columns of a `type` field holding `value` (exactly one set). */
export function encodeFieldValue(type: FieldType, value: FieldValue): ValueRow {
  switch (type) {
    case 'number':
      return { valueText: null, valueNum: value as number, valueJson: null };
    case 'boolean':
      return { valueText: null, valueNum: value ? 1 : 0, valueJson: null };
    case 'multi_choice':
      return { valueText: null, valueNum: null, valueJson: value as string[] };
    default:
      return { valueText: value as string, valueNum: null, valueJson: null };
  }
}

/** Equality of two stored values (arrays element-wise). */
export function sameFieldValue(a: FieldValue | null, b: FieldValue | null): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => x === b[i]);
  return a === b;
}

/**
 * Field values per task matching `scope` (a condition on `tasks`), by field id, live (not archived) fields only:
 * `'list'` = the fields shown on cards or rows (`onCard || inList`) plus every choice and boolean field (board
 * swimlanes group by them), `'group'` = only the choice and boolean fields (`GROUPABLE_FIELD_TYPES`, the task index),
 * `'all'` = every live field (the detail).
 */
export function fieldValuesByTask(
  db: Db,
  scope: SQL,
  mode: 'list' | 'group' | 'all',
): Map<string, Record<string, FieldValue>> {
  const groupable = inArray(customFields.type, [...GROUPABLE_FIELD_TYPES]);
  const rows = db
    .select({
      taskId: taskFieldValues.taskId,
      fieldId: taskFieldValues.fieldId,
      type: customFields.type,
      valueText: taskFieldValues.valueText,
      valueNum: taskFieldValues.valueNum,
      valueJson: taskFieldValues.valueJson,
    })
    .from(taskFieldValues)
    .innerJoin(tasks, eq(tasks.id, taskFieldValues.taskId))
    .innerJoin(customFields, eq(customFields.id, taskFieldValues.fieldId))
    .where(
      and(
        scope,
        isNull(customFields.archivedAt),
        mode === 'list'
          ? or(eq(customFields.onCard, true), eq(customFields.inList, true), groupable)
          : mode === 'group'
            ? groupable
            : undefined,
      ),
    )
    .all();
  const map = new Map<string, Record<string, FieldValue>>();
  for (const r of rows) {
    const value = decodeFieldValue(r.type, r);
    if (value === null) continue;
    const rec = map.get(r.taskId) ?? {};
    rec[r.fieldId] = value;
    map.set(r.taskId, rec);
  }
  return map;
}

/** Every stored value of the task (archived fields included), by field id. */
export function storedFieldValues(
  db: Db,
  taskId: string,
  fieldIds?: string[],
): Map<string, ValueRow & { fieldId: string }> {
  if (fieldIds && fieldIds.length === 0) return new Map();
  const rows = db
    .select({
      fieldId: taskFieldValues.fieldId,
      valueText: taskFieldValues.valueText,
      valueNum: taskFieldValues.valueNum,
      valueJson: taskFieldValues.valueJson,
    })
    .from(taskFieldValues)
    .where(and(eq(taskFieldValues.taskId, taskId), fieldIds ? inArray(taskFieldValues.fieldId, fieldIds) : undefined))
    .all();
  return new Map(rows.map((r) => [r.fieldId, r]));
}

/** A resolved input value: the field and its stored-form value (null = clear). */
export interface ResolvedFieldValue {
  field: CustomField;
  value: FieldValue | null;
}

/** What `resolveFieldInput` needs of the fields service. */
export interface FieldLookup {
  get(id: string): CustomField | null;
  mustGetByName(projectId: string, name: string): CustomField;
  liveOf(projectId: string): CustomField[];
}

/** A NotFoundError with a custom message (keeps the 404 mapping). */
function notFoundWith(entity: string, id: string, message: string): NotFoundError {
  const err = new NotFoundError(entity, id);
  err.message = message;
  return err;
}

/**
 * The field values a task input asks for (CONTRACT "Custom fields"): `fieldValues` (by field id, option ids) and
 * `fields` (by name, any case, option names), `fields` winning per field; undefined when neither is given. Errors
 * (thrown before anything is written): unknown field NotFoundError (`Field not found: <ref> (available: ...)`),
 * another project's field ConflictError, archived field ConflictError (`Field <name> is archived`), invalid value
 * InvalidInputError (names the field and the expected type), unknown option NotFoundError (lists the options).
 */
export function resolveFieldInput(
  lookup: FieldLookup,
  projectId: string,
  input: { fieldValues?: Record<string, unknown>; fields?: Record<string, unknown> },
): Map<string, ResolvedFieldValue> | undefined {
  if (input.fieldValues === undefined && input.fields === undefined) return undefined;
  const out = new Map<string, ResolvedFieldValue>();
  const accept = (field: CustomField, raw: unknown, by: 'id' | 'name') => {
    if (field.archivedAt !== null) throw new ConflictError(`Field ${field.name} is archived`);
    const parsed = parseFieldValue(field, raw, by);
    if (!parsed.ok) {
      if (parsed.reason === 'unknown_option') throw notFoundWith('Option', String(raw), parsed.error);
      throw new InvalidInputError(parsed.error);
    }
    out.set(field.id, { field, value: parsed.value });
  };
  for (const [id, raw] of Object.entries(input.fieldValues ?? {})) {
    const field = lookup.get(id);
    if (!field) {
      const names = lookup.liveOf(projectId).map((f) => `${f.id} (${f.name})`);
      throw notFoundWith(
        'Field',
        id,
        `Field not found: ${id} (${names.length ? `available: ${names.join(', ')}` : 'none defined'})`,
      );
    }
    if (field.projectId !== projectId) throw new ConflictError(`Field ${field.name} belongs to another project`);
    accept(field, raw, 'id');
  }
  for (const [name, raw] of Object.entries(input.fields ?? {}))
    accept(lookup.mustGetByName(projectId, name), raw, 'name');
  return out;
}

/** `Name (type)` or `Name (choice: a, b)`, for the required-fields message. */
const describeField = (f: CustomField): string =>
  isChoiceFieldType(f.type)
    ? `${f.name} (${f.type}: ${f.options.map((o) => o.name).join(', ')})`
    : `${f.name} (${f.type})`;

/**
 * ConflictError `Required fields missing: A (choice: x, y), B (date)` when a live required field of `live` has no
 * value in `resolved` (CONTRACT "Custom fields", required); `prefix` names the item of a bulk create.
 */
export function assertRequiredFields(
  live: CustomField[],
  resolved: Map<string, ResolvedFieldValue> | undefined,
  prefix = '',
): void {
  const missing = live.filter((f) => f.required && (resolved?.get(f.id)?.value ?? null) === null);
  if (missing.length === 0) return;
  throw new ConflictError(`${prefix}Required fields missing: ${missing.map(describeField).join(', ')}`);
}

/** One changed field value of a task: stored forms (null = unset). */
export interface FieldChange {
  field: CustomField;
  from: FieldValue | null;
  to: FieldValue | null;
}

/**
 * The changes `resolved` makes to the task's stored values (MERGE: other fields untouched; equal values skipped).
 * `forbidClearRequired`: clearing a set value of a required field is a ConflictError (updates; CONTRACT "Custom fields").
 */
export function planFieldChanges(
  db: Db,
  taskId: string,
  resolved: Map<string, ResolvedFieldValue>,
  opts: { forbidClearRequired?: boolean } = {},
): FieldChange[] {
  const stored = storedFieldValues(db, taskId, [...resolved.keys()]);
  const changes: FieldChange[] = [];
  for (const { field, value } of resolved.values()) {
    const row = stored.get(field.id);
    const from = row ? decodeFieldValue(field.type, row) : null;
    if (sameFieldValue(from, value)) continue;
    if (value === null && opts.forbidClearRequired && field.required) {
      throw new ConflictError(`Field ${field.name} is required; it cannot be cleared`);
    }
    changes.push({ field, from, to: value });
  }
  return changes;
}

/** `task.updated` `fields` payload: `{<name>: {from, to}}` in display form (option names; null = unset). */
export function fieldDiffPayload(
  changes: readonly FieldChange[],
): Record<string, { from: FieldValue | null; to: FieldValue | null }> {
  return Object.fromEntries(
    changes.map((c) => [
      c.field.name,
      { from: formatFieldValue(c.field, c.from), to: formatFieldValue(c.field, c.to) },
    ]),
  );
}

/** Writes `changes` (upsert / delete rows); must run inside `ctx.mutate`. */
export function applyFieldChanges(db: Db, taskId: string, changes: FieldChange[], ts: string): void {
  for (const { field, to } of changes) {
    const where = and(eq(taskFieldValues.taskId, taskId), eq(taskFieldValues.fieldId, field.id));
    if (to === null) {
      db.delete(taskFieldValues).where(where).run();
      continue;
    }
    const cols = encodeFieldValue(field.type, to);
    db.insert(taskFieldValues)
      .values({ taskId, fieldId: field.id, ...cols, updatedAt: ts })
      .onConflictDoUpdate({
        target: [taskFieldValues.taskId, taskFieldValues.fieldId],
        set: { ...cols, updatedAt: ts },
      })
      .run();
  }
}

/** Copies every value row of `fromTaskId` (archived fields included) to `toTaskId` (clone). */
export function copyFieldValues(db: Db, fromTaskId: string, toTaskId: string, ts: string): void {
  const rows = db.select().from(taskFieldValues).where(eq(taskFieldValues.taskId, fromTaskId)).all();
  for (const r of rows)
    db.insert(taskFieldValues)
      .values({ ...r, taskId: toTaskId, updatedAt: ts })
      .run();
}

/**
 * Values by field id in portable / display form by field name (`{<name>: value}`, option names): only the fields of
 * `fields` with a value, in `fields` order (CONTRACT "Custom fields", export shape). Used by activity, export, MCP.
 */
export function namedFieldValues(
  fields: readonly CustomField[],
  values: Record<string, FieldValue> | undefined,
): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  if (!values) return out;
  for (const f of fields) {
    const v = formatFieldValue(f, values[f.id]);
    if (v !== null && !(Array.isArray(v) && v.length === 0)) out[f.name] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sorting by a field (`sort=field:<id>` on the paged list, CONTRACT "Custom fields")
// ---------------------------------------------------------------------------

const SORT_FV = 'sort_fv';
const sortFv = alias(taskFieldValues, SORT_FV);

/** What the sort key needs of a field. */
export type SortField = Pick<CustomField, 'id' | 'type' | 'options'>;

/**
 * The per-task sort key of a sortable field (an expression on `tasks`, NULL = no value): text = `value_text` (compare
 * with `collate`, i.e. NOCASE), date = `value_text` (`YYYY-MM-DD`), number / boolean = `value_num`, choice = the
 * option's index in `options` (NULL for an id no longer among them). `cursorValue` is the JS type of a non-null key.
 */
export function fieldSortKey(field: SortField): { expr: SQL; collate: boolean; cursorValue: 'string' | 'number' } {
  const column = field.type === 'number' || field.type === 'boolean' ? sortFv.valueNum : sortFv.valueText;
  const value = sql`(SELECT ${column} FROM ${taskFieldValues} AS ${sql.identifier(SORT_FV)} WHERE ${sortFv.taskId} = ${tasks.id} AND ${sortFv.fieldId} = ${field.id})`;
  if (field.type === 'choice') {
    const expr =
      field.options.length === 0
        ? sql`NULL`
        : sql`(CASE ${value} ${sql.join(
            field.options.map((o, i) => sql`WHEN ${o.id} THEN ${i}`),
            sql` `,
          )} END)`;
    return { expr, collate: false, cursorValue: 'number' };
  }
  if (field.type === 'text') return { expr: value, collate: true, cursorValue: 'string' };
  return { expr: value, collate: false, cursorValue: field.type === 'date' ? 'string' : 'number' };
}

// ---------------------------------------------------------------------------
// The `fields` list filter (CONTRACT "Task list filters")
// ---------------------------------------------------------------------------

const MATCH_FIELD = 'match_field';
const matchField = alias(taskFieldValues, MATCH_FIELD);
const MATCH_FV = 'match_fv';
const matchFv = alias(taskFieldValues, MATCH_FV);
const MATCH_CF = 'match_cf';
const matchCf = alias(customFields, MATCH_CF);

/** `EXISTS (a value row of the field on the task [AND extra])`. */
const hasValue = (fieldId: string, extra?: SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM ${taskFieldValues} AS ${sql.identifier(MATCH_FIELD)} WHERE ${matchField.taskId} = ${tasks.id} AND ${matchField.fieldId} = ${fieldId}${extra ? sql` AND ${extra}` : sql``})`;

const listOf = (values: readonly string[]): SQL =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );

/** A finite number from a range bound; InvalidInputError otherwise. */
function numberBound(raw: string, field: CustomField): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n))
    throw new InvalidInputError(`fields filter on ${field.name} (number): "${raw}" is not a number`);
  return n;
}

/**
 * Condition on `tasks` for one `fields` clause. `field` undefined (unknown id, or another project's) matches nothing;
 * an expression the field's type does not take is an InvalidInputError (400).
 */
export function fieldClauseMatch(clause: FieldFilterClause, field: CustomField | undefined): SQL {
  if (!field) return sql`0`;
  const bad = (expr: string) =>
    new InvalidInputError(`fields filter on ${field.name} (${field.type}): ${expr} is not valid for this type`);
  switch (clause.op) {
    case 'none':
      return sql`NOT ${hasValue(field.id)}`;
    case 'any':
      return hasValue(field.id);
    case 'in':
      if (field.type === 'choice')
        return hasValue(field.id, sql`${matchField.valueText} IN (${listOf(clause.values)})`);
      if (field.type === 'multi_choice') {
        return hasValue(
          field.id,
          sql`EXISTS (SELECT 1 FROM json_each(${matchField.valueJson}) AS je WHERE je.value IN (${listOf(clause.values)}))`,
        );
      }
      throw bad('option ids');
    case 'bool': {
      if (field.type !== 'boolean') throw bad(String(clause.bool));
      const isTrue = hasValue(field.id, sql`${matchField.valueNum} = 1`);
      // `false` also matches tasks without a value.
      return clause.bool ? isTrue : sql`NOT ${isTrue}`;
    }
    case 'range': {
      if (field.type === 'number') {
        const lo = clause.min === undefined ? undefined : numberBound(clause.min, field);
        const hi = clause.max === undefined ? undefined : numberBound(clause.max, field);
        return hasValue(
          field.id,
          and(
            sql`${matchField.valueNum} IS NOT NULL`,
            lo === undefined ? undefined : sql`${matchField.valueNum} >= ${lo}`,
            hi === undefined ? undefined : sql`${matchField.valueNum} <= ${hi}`,
          )!,
        );
      }
      if (field.type === 'date') {
        for (const b of [clause.min, clause.max]) {
          if (b !== undefined && !isFieldDate(b))
            throw new InvalidInputError(`fields filter on ${field.name} (date): "${b}" is not a date YYYY-MM-DD`);
        }
        return hasValue(
          field.id,
          and(
            sql`${matchField.valueText} IS NOT NULL`,
            clause.min === undefined ? undefined : sql`${matchField.valueText} >= ${clause.min}`,
            clause.max === undefined ? undefined : sql`${matchField.valueText} <= ${clause.max}`,
          )!,
        );
      }
      throw bad('a range');
    }
  }
}

/** Condition on `tasks`: every clause matches (AND); `defs` = the project's fields (archived included). */
export function fieldFilterMatch(clauses: readonly FieldFilterClause[], defs: readonly CustomField[]): SQL | undefined {
  if (clauses.length === 0) return undefined;
  const byId = new Map(defs.map((f) => [f.id, f]));
  return and(...clauses.map((c) => fieldClauseMatch(c, byId.get(c.fieldId))));
}

/** `q` term condition on `tasks`: a value of a live text field of the task matches the LIKE `pattern` (escaped). */
export function textFieldTermMatch(pattern: string): SQL {
  return sql`EXISTS (SELECT 1 FROM ${taskFieldValues} AS ${sql.identifier(MATCH_FV)} JOIN ${customFields} AS ${sql.identifier(MATCH_CF)} ON ${matchCf.id} = ${matchFv.fieldId} WHERE ${matchFv.taskId} = ${tasks.id} AND ${matchCf.type} = 'text' AND ${matchCf.archivedAt} IS NULL AND ${matchFv.valueText} LIKE ${pattern} ESCAPE '\\')`;
}
