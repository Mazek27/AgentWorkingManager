import type { CustomField, FieldFilterClause } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  boolClause,
  boolValue,
  choiceValue,
  filterableFields,
  pickChoice,
  rangeBounds,
  rangeClause,
  unknownClauses,
  withClause,
} from './fieldFilters';

const ts = '2026-10-08T00:00:00.000Z';
const f = (id: string, type: CustomField['type'], extra: Partial<CustomField> = {}): CustomField =>
  ({
    id,
    projectId: 'p1',
    name: id,
    type,
    options: [],
    onCard: false,
    inList: false,
    filterable: true,
    required: false,
    position: 1,
    archivedAt: null,
    createdAt: ts,
    updatedAt: ts,
    ...extra,
  }) as CustomField;

describe('filterableFields', () => {
  it('keeps live filterable non-text fields in position order; the rest are unknown for a clause', () => {
    const fields = [
      f('b', 'number', { position: 2 }),
      f('a', 'choice', { position: 1 }),
      f('t', 'text'),
      f('x', 'boolean', { filterable: false }),
      f('z', 'date', { archivedAt: ts }),
    ];
    expect(filterableFields(fields).map((x) => x.id)).toEqual(['a', 'b']);
    const clauses: FieldFilterClause[] = [
      { fieldId: 'a', op: 'any' },
      { fieldId: 'z', op: 'any' },
      { fieldId: 'gone', op: 'none' },
    ];
    expect(unknownClauses(clauses, fields).map((c) => c.fieldId)).toEqual(['z', 'gone']);
  });
});

describe('clause helpers', () => {
  const a: FieldFilterClause = { fieldId: 'a', op: 'any' };
  const b: FieldFilterClause = { fieldId: 'b', op: 'none' };

  it('withClause replaces in place, appends, removes and caps', () => {
    expect(withClause([a, b], 'a', { fieldId: 'a', op: 'none' })).toEqual([{ fieldId: 'a', op: 'none' }, b]);
    expect(withClause([a], 'b', b)).toEqual([a, b]);
    expect(withClause([a, b], 'a', null)).toEqual([b]);
    const five = ['1', '2', '3', '4', '5'].map((id): FieldFilterClause => ({ fieldId: id, op: 'any' }));
    expect(withClause(five, '6', a)).toHaveLength(5);
  });

  it('choice pick: None is exclusive', () => {
    expect(pickChoice('a', undefined, ['o1', 'o2'])).toEqual({ fieldId: 'a', op: 'in', values: ['o1', 'o2'] });
    expect(pickChoice('a', { fieldId: 'a', op: 'in', values: ['o1'] }, ['o1', 'none'])).toEqual({
      fieldId: 'a',
      op: 'none',
    });
    expect(pickChoice('a', { fieldId: 'a', op: 'none' }, ['none', 'o1'])).toEqual({
      fieldId: 'a',
      op: 'in',
      values: ['o1'],
    });
    expect(pickChoice('a', { fieldId: 'a', op: 'none' }, [])).toBeNull();
    expect(choiceValue({ fieldId: 'a', op: 'none' })).toEqual(['none']);
    expect(choiceValue(undefined)).toEqual([]);
  });

  it('boolean and range', () => {
    expect(boolClause('a', 'false')).toEqual({ fieldId: 'a', op: 'bool', bool: false });
    expect(boolClause('a', '')).toBeNull();
    expect(boolValue({ fieldId: 'a', op: 'bool', bool: true })).toBe('true');
    expect(rangeClause('a', ' 1 ', '')).toEqual({ fieldId: 'a', op: 'range', min: '1' });
    expect(rangeClause('a', '', '')).toBeNull();
    expect(rangeBounds({ fieldId: 'a', op: 'range', max: '9' })).toEqual({ min: '', max: '9' });
  });
});
