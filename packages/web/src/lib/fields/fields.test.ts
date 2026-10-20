import type { CustomField } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  fieldsFor,
  fieldValueOf,
  fieldValueText,
  formatFieldDate,
  isEmptyValue,
  liveFields,
  missingRequired,
  pickedOptions,
} from './fields';

const ts = '2026-10-08T00:00:00.000Z';
const base = {
  projectId: 'p1',
  onCard: false,
  inList: false,
  filterable: false,
  required: false,
  archivedAt: null,
  createdAt: ts,
  updatedAt: ts,
};

const severity: CustomField = {
  ...base,
  id: 'f1',
  name: 'Severity',
  type: 'choice',
  position: 1,
  onCard: true,
  options: [
    { id: 'o1', name: 'low', color: 'green' },
    { id: 'o2', name: 'high', color: 'red' },
  ],
};
const tags: CustomField = {
  ...base,
  id: 'f2',
  name: 'Areas',
  type: 'multi_choice',
  position: 2,
  inList: true,
  options: [
    { id: 'a1', name: 'api', color: 'blue' },
    { id: 'a2', name: 'ui', color: 'pink' },
  ],
};
const due: CustomField = {
  ...base,
  id: 'f3',
  name: 'Due',
  type: 'date',
  position: 3,
  onCard: true,
  inList: true,
  options: [],
};
const points: CustomField = {
  ...base,
  id: 'f4',
  name: 'Points',
  type: 'number',
  position: 4,
  required: true,
  options: [],
};
const flag: CustomField = {
  ...base,
  id: 'f5',
  name: 'Blocked upstream',
  type: 'boolean',
  position: 5,
  onCard: true,
  options: [],
};
const old: CustomField = {
  ...base,
  id: 'f6',
  name: 'Old',
  type: 'text',
  position: 0,
  onCard: true,
  archivedAt: ts,
  options: [],
};

describe('isEmptyValue', () => {
  it('treats null, blank text and empty lists as unset, but not false or 0', () => {
    expect([null, undefined, '', '  ', []].every((v) => isEmptyValue(v))).toBe(true);
    expect([false, 0, 'x', ['a']].some((v) => isEmptyValue(v))).toBe(false);
  });
});

describe('fieldValueText', () => {
  it('shows option names, Yes / No, numbers and dates', () => {
    expect(fieldValueText(severity, 'o2')).toBe('high');
    expect(fieldValueText(tags, ['a1', 'a2'])).toBe('api, ui');
    expect(fieldValueText(tags, ['gone'])).toBe('');
    expect(fieldValueText(flag, true)).toBe('Yes');
    expect(fieldValueText(flag, false)).toBe('No');
    expect(fieldValueText(points, 1234)).toBe((1234).toLocaleString());
    expect(fieldValueText(due, '2026-10-08')).toBe(formatFieldDate('2026-10-08'));
    expect(fieldValueText(severity, null)).toBe('');
  });

  it('leaves a non-date string alone', () => {
    expect(formatFieldDate('soon')).toBe('soon');
  });
});

describe('pickedOptions / fieldValueOf', () => {
  it('keeps option order and drops unknown ids', () => {
    expect(pickedOptions(tags, ['a2', 'a1', 'zz']).map((o) => o.name)).toEqual(['api', 'ui']);
    expect(fieldValueOf({ f5: false }, flag)).toBe(false);
    expect(fieldValueOf({ f1: '' }, severity)).toBeNull();
    expect(fieldValueOf(undefined, severity)).toBeNull();
  });
});

describe('fieldsFor', () => {
  const all = [flag, due, old, tags, severity, points];
  const task = { fields: { f1: 'o1', f2: ['a1'], f3: '2026-10-08', f4: 3, f5: false, f6: 'x' } };

  it('lists live fields with the flag and a value, in position order', () => {
    expect(fieldsFor(task, all, 'card').map((i) => i.field.name)).toEqual(['Severity', 'Due', 'Blocked upstream']);
    expect(fieldsFor(task, all, 'list').map((i) => i.field.name)).toEqual(['Areas', 'Due']);
  });

  it('skips fields without a value and tasks without fields', () => {
    expect(fieldsFor({ fields: { f1: 'o1' } }, all, 'card').map((i) => i.field.name)).toEqual(['Severity']);
    expect(fieldsFor({}, all, 'card')).toEqual([]);
    expect(fieldsFor({ fields: { f1: 'gone' } }, all, 'card')).toEqual([]);
  });
});

describe('missingRequired / liveFields', () => {
  it('names live required fields without a value', () => {
    expect(
      missingRequired([severity, points, { ...points, id: 'f9', name: 'Gone', archivedAt: ts }], {}).map((f) => f.name),
    ).toEqual(['Points']);
    expect(missingRequired([points], { f4: 0 })).toEqual([]);
    expect(missingRequired([points], { f4: null })).toHaveLength(1);
  });

  it('sorts by position and drops archived ones', () => {
    expect(liveFields([points, old, severity]).map((f) => f.name)).toEqual(['Severity', 'Points']);
  });
});
