/** Pure helpers of the List / Board custom field filter controls (CONTRACT "Task list filters"). */
import { type CustomField, FIELD_FILTER_MAX, type FieldFilterClause } from '@awm/shared';
import { liveFields } from './fields';

type FilterableShape = Pick<CustomField, 'id' | 'archivedAt' | 'position' | 'filterable' | 'type'>;

/** The fields that get a filter control: live, `filterable`, and not free text (text is matched by the search box). */
export function filterableFields<T extends FilterableShape>(fields: readonly T[]): T[] {
  return liveFields(fields).filter((f) => f.filterable && f.type !== 'text');
}

/** The clause on a field, if any (the first one; the controls keep at most one per field). */
export const clauseOf = (clauses: readonly FieldFilterClause[], fieldId: string): FieldFilterClause | undefined =>
  clauses.find((c) => c.fieldId === fieldId);

/**
 * The clauses with the one on `fieldId` replaced by `next` (appended when new; removed when `next` is null).
 * Capped at FIELD_FILTER_MAX.
 */
export function withClause(
  clauses: readonly FieldFilterClause[],
  fieldId: string,
  next: FieldFilterClause | null,
): FieldFilterClause[] {
  const at = clauses.findIndex((c) => c.fieldId === fieldId);
  const rest = clauses.filter((c) => c.fieldId !== fieldId);
  if (next === null) return rest;
  const out = at < 0 ? [...rest, next] : [...rest.slice(0, at), next, ...rest.slice(at)];
  return out.slice(0, FIELD_FILTER_MAX);
}

/** Clauses naming a field with no control (deleted, archived or no longer filterable): shown as removable chips. */
export function unknownClauses(
  clauses: readonly FieldFilterClause[],
  fields: readonly FilterableShape[],
): FieldFilterClause[] {
  const known = new Set(filterableFields(fields).map((f) => f.id));
  return clauses.filter((c) => !known.has(c.fieldId));
}

/** The MultiSelect value of a choice clause (`none` is its own option). */
export function choiceValue(clause: FieldFilterClause | undefined): string[] {
  if (!clause) return [];
  if (clause.op === 'none') return ['none'];
  return clause.op === 'in' ? clause.values : [];
}

/**
 * The clause after a MultiSelect pick: ticking "None" replaces the options with `none`; ticking an option while
 * `none` is on replaces `none` with the picked options; nothing picked = no clause.
 */
export function pickChoice(
  fieldId: string,
  prev: FieldFilterClause | undefined,
  next: string[],
): FieldFilterClause | null {
  if (prev?.op !== 'none' && next.includes('none')) return { fieldId, op: 'none' };
  const values = next.filter((v) => v !== 'none');
  return values.length > 0 ? { fieldId, op: 'in', values } : null;
}

/** `''` (any), `true` or `false` for the Yes / No select. */
export const boolValue = (clause: FieldFilterClause | undefined): '' | 'true' | 'false' =>
  clause?.op === 'bool' ? (clause.bool ? 'true' : 'false') : '';

/** The clause of the Yes / No select (`false` also matches tasks with no value, server side). */
export const boolClause = (fieldId: string, v: string): FieldFilterClause | null =>
  v === 'true' || v === 'false' ? { fieldId, op: 'bool', bool: v === 'true' } : null;

/** The bounds of a range clause ('' = open). */
export function rangeBounds(clause: FieldFilterClause | undefined): { min: string; max: string } {
  return clause?.op === 'range' ? { min: clause.min ?? '', max: clause.max ?? '' } : { min: '', max: '' };
}

/** A range clause from the two inputs; no clause when both are empty. */
export function rangeClause(fieldId: string, min: string, max: string): FieldFilterClause | null {
  const lo = min.trim();
  const hi = max.trim();
  if (lo === '' && hi === '') return null;
  return { fieldId, op: 'range', ...(lo === '' ? {} : { min: lo }), ...(hi === '' ? {} : { max: hi }) };
}
