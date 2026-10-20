/** Pure helpers for custom field values on cards, rows, the task page and the new-task form. */
import { type CustomField, type FieldOption, type FieldValue, isChoiceFieldType } from '@awm/shared';

/** Where a value is shown: Board / Overview cards (`onCard`) or List rows (`inList`). */
export type FieldSurface = 'card' | 'list';

/** Field values of a task by field id (`TaskWithCounts.fields`; absent on a server from before custom fields). */
export type TaskFieldValues = Readonly<Record<string, FieldValue>> | undefined;

/** Max field chips on a card / row before the rest collapse into `+N`. */
export const FIELD_CHIPS_SHOWN = 3;

/** Unset: null / undefined, blank text, an empty list. (`false` and `0` are values.) */
export function isEmptyValue(value: FieldValue | null | undefined): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/** `2026-10-08` as a local-looking date (`8 Oct 2026`); the string unchanged when it is not a date. */
export function formatFieldDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** The options a choice value picks (option order; ids that no longer exist are dropped). */
export function pickedOptions(field: CustomField, value: FieldValue | null | undefined): FieldOption[] {
  if (!isChoiceFieldType(field.type) || isEmptyValue(value)) return [];
  const ids = Array.isArray(value) ? value : [String(value)];
  return field.options.filter((o) => ids.includes(o.id));
}

/** A value as plain text: option names (joined with ", "), a formatted date and number, Yes / No; '' when unset. */
export function fieldValueText(field: CustomField, value: FieldValue | null | undefined): string {
  if (isEmptyValue(value)) return '';
  switch (field.type) {
    case 'boolean':
      return value === true ? 'Yes' : 'No';
    case 'number':
      return typeof value === 'number' ? value.toLocaleString() : String(value);
    case 'date':
      return formatFieldDate(String(value));
    case 'choice':
    case 'multi_choice':
      return pickedOptions(field, value)
        .map((o) => o.name)
        .join(', ');
    default:
      return String(value);
  }
}

/** A field's value on a task, or null when unset (a `false` boolean is set). */
export function fieldValueOf(values: TaskFieldValues, field: Pick<CustomField, 'id'>): FieldValue | null {
  const v = values?.[field.id];
  return isEmptyValue(v) ? null : (v as FieldValue);
}

/**
 * The fields to show on a surface: live fields flagged for it that have a value on the task, in position order.
 * (A choice whose options are all gone counts as unset.)
 */
export function fieldsFor(
  task: { fields?: TaskFieldValues },
  fields: readonly CustomField[],
  surface: FieldSurface,
): Array<{ field: CustomField; value: FieldValue }> {
  const out: Array<{ field: CustomField; value: FieldValue }> = [];
  for (const field of [...fields].sort((a, b) => a.position - b.position)) {
    if (field.archivedAt !== null) continue;
    if (!(surface === 'card' ? field.onCard : field.inList)) continue;
    const value = fieldValueOf(task.fields, field);
    if (value === null) continue;
    if (isChoiceFieldType(field.type) && pickedOptions(field, value).length === 0) continue;
    out.push({ field, value });
  }
  return out;
}

/** Live required fields without a value in `values` (by field id), in position order (mirrors the server's create check). */
export function missingRequired(
  fields: readonly CustomField[],
  values: Readonly<Record<string, FieldValue | null | undefined>>,
): CustomField[] {
  return liveFields(fields).filter((f) => f.required && isEmptyValue(values[f.id]));
}

/** Live fields in position order (what the editors list). */
export function liveFields<T extends Pick<CustomField, 'archivedAt' | 'position'>>(fields: readonly T[]): T[] {
  return fields.filter((f) => f.archivedAt === null).sort((a, b) => a.position - b.position);
}
