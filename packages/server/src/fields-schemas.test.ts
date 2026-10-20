import {
  CreateFieldInput,
  CreateTaskInput,
  CustomFieldSchema,
  DefineFieldInput,
  encodeFieldFilters,
  FIELD_FILTER_MAX,
  FIELD_TEXT_MAX,
  type FieldDef,
  formatFieldValue,
  isFieldDate,
  MAX_FIELDS_PER_PROJECT,
  MAX_MULTI_CHOICE,
  parseFieldFilters,
  parseFieldValue,
  SEARCH_KINDS,
  SetFieldValueInput,
  TaskFilterSchema,
  TaskPageQuerySchema,
  UpdateFieldInput,
  UpdateTaskInput,
  VIEW_QUERY_KEYS,
} from '@awm/shared';
import { describe, expect, it } from 'vitest';

const options = [
  { id: 'o1', name: 'Low', color: 'gray' as const },
  { id: 'o2', name: 'High', color: 'red' as const },
  { id: 'o3', name: 'Urgent', color: 'orange' as const },
];
const field = (type: FieldDef['type'], name = 'F'): FieldDef => ({
  type,
  name,
  options: type === 'choice' || type === 'multi_choice' ? options : [],
});

describe('parseFieldValue', () => {
  it('null, undefined, blank strings and [] clear the value for every type', () => {
    for (const type of ['text', 'number', 'date', 'choice', 'multi_choice', 'boolean'] as const) {
      for (const raw of [null, undefined, '', '   ', []]) {
        expect(parseFieldValue(field(type), raw, 'id'), `${type} ${JSON.stringify(raw)}`).toEqual({
          ok: true,
          value: null,
        });
      }
    }
  });

  it('text: trimmed, at most FIELD_TEXT_MAX characters', () => {
    expect(parseFieldValue(field('text'), '  hello  ', 'name')).toEqual({ ok: true, value: 'hello' });
    expect(parseFieldValue(field('text'), 'x'.repeat(FIELD_TEXT_MAX), 'name')).toMatchObject({ ok: true });
    expect(parseFieldValue(field('text', 'Notes'), 'x'.repeat(FIELD_TEXT_MAX + 1), 'name')).toEqual({
      ok: false,
      reason: 'invalid',
      error: `Field Notes (text): expected text (1-${FIELD_TEXT_MAX} characters)`,
    });
    expect(parseFieldValue(field('text'), 12, 'name')).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('number: finite numbers and numeric strings', () => {
    expect(parseFieldValue(field('number'), 3.5, 'id')).toEqual({ ok: true, value: 3.5 });
    expect(parseFieldValue(field('number'), ' -2 ', 'name')).toEqual({ ok: true, value: -2 });
    expect(parseFieldValue(field('number'), 0, 'id')).toEqual({ ok: true, value: 0 });
    for (const bad of ['abc', '1e999', Infinity, Number.NaN, true, [1]]) {
      expect(parseFieldValue(field('number', 'Points'), bad, 'id'), String(bad)).toMatchObject({
        ok: false,
        reason: 'invalid',
        error: 'Field Points (number): expected a number',
      });
    }
  });

  it('date: real YYYY-MM-DD dates only', () => {
    expect(parseFieldValue(field('date'), '2026-02-28', 'id')).toEqual({ ok: true, value: '2026-02-28' });
    expect(parseFieldValue(field('date'), '2028-02-29', 'id')).toEqual({ ok: true, value: '2028-02-29' });
    for (const bad of ['2026-02-30', '2026-13-01', '2026-1-1', '2026-01-01T00:00:00Z', 'tomorrow', 20260101]) {
      expect(parseFieldValue(field('date'), bad, 'id'), String(bad)).toMatchObject({ ok: false, reason: 'invalid' });
    }
    expect(isFieldDate('2026-02-29')).toBe(false);
    expect(isFieldDate('2024-02-29')).toBe(true);
  });

  it('boolean: true / false only', () => {
    expect(parseFieldValue(field('boolean'), true, 'id')).toEqual({ ok: true, value: true });
    expect(parseFieldValue(field('boolean'), false, 'name')).toEqual({ ok: true, value: false });
    expect(parseFieldValue(field('boolean'), 'yes', 'name')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(parseFieldValue(field('boolean'), 1, 'name')).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('choice: by option id or by option name (any case); stores the option id', () => {
    expect(parseFieldValue(field('choice'), 'o2', 'id')).toEqual({ ok: true, value: 'o2' });
    expect(parseFieldValue(field('choice'), 'hIgH', 'name')).toEqual({ ok: true, value: 'o2' });
    // Ids are not names and names are not ids.
    expect(parseFieldValue(field('choice', 'Severity'), 'High', 'id')).toEqual({
      ok: false,
      reason: 'unknown_option',
      error: 'Field Severity: unknown option "High" (options: o1 (Low), o2 (High), o3 (Urgent))',
    });
    expect(parseFieldValue(field('choice', 'Severity'), 'o2', 'name')).toEqual({
      ok: false,
      reason: 'unknown_option',
      error: 'Field Severity: unknown option "o2" (options: Low, High, Urgent)',
    });
    expect(parseFieldValue(field('choice'), ['o1'], 'id')).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('multi_choice: deduplicated ids in option order; at most MAX_MULTI_CHOICE; unknown options rejected', () => {
    expect(parseFieldValue(field('multi_choice'), ['o3', 'o1', 'o3'], 'id')).toEqual({ ok: true, value: ['o1', 'o3'] });
    expect(parseFieldValue(field('multi_choice'), ['urgent', 'LOW', 'Low'], 'name')).toEqual({
      ok: true,
      value: ['o1', 'o3'],
    });
    expect(parseFieldValue(field('multi_choice'), ['Low', 'nope'], 'name')).toMatchObject({
      ok: false,
      reason: 'unknown_option',
    });
    expect(parseFieldValue(field('multi_choice'), 'Low', 'name')).toMatchObject({ ok: false, reason: 'invalid' });
    const tooMany = Array.from({ length: MAX_MULTI_CHOICE + 1 }, () => 'o1');
    expect(parseFieldValue(field('multi_choice'), tooMany, 'id')).toMatchObject({ ok: false, reason: 'invalid' });
  });
});

describe('formatFieldValue', () => {
  it('turns option ids into names; drops unknown ids; leaves other types unchanged', () => {
    expect(formatFieldValue(field('choice'), 'o2')).toBe('High');
    expect(formatFieldValue(field('choice'), 'gone')).toBeNull();
    expect(formatFieldValue(field('multi_choice'), ['o1', 'gone', 'o3'])).toEqual(['Low', 'Urgent']);
    expect(formatFieldValue(field('number'), 4)).toBe(4);
    expect(formatFieldValue(field('boolean'), false)).toBe(false);
    expect(formatFieldValue(field('date'), '2026-01-02')).toBe('2026-01-02');
    expect(formatFieldValue(field('text'), null)).toBeNull();
    expect(formatFieldValue(field('text'), undefined)).toBeNull();
  });
});

describe('parseFieldFilters / encodeFieldFilters', () => {
  it('parses every expression kind and round-trips', () => {
    const raw = 'f1:none;f2:any;f3:a,b,a;f4:true;f5:1.5..10';
    const parsed = parseFieldFilters(raw);
    expect(parsed).toEqual({
      ok: true,
      clauses: [
        { fieldId: 'f1', op: 'none' },
        { fieldId: 'f2', op: 'any' },
        { fieldId: 'f3', op: 'in', values: ['a', 'b'] },
        { fieldId: 'f4', op: 'bool', bool: true },
        { fieldId: 'f5', op: 'range', min: '1.5', max: '10' },
      ],
    });
    expect(encodeFieldFilters(parsed.ok ? parsed.clauses : [])).toBe('f1:none;f2:any;f3:a,b;f4:true;f5:1.5..10');
    expect(parseFieldFilters('d:2026-01-01..')).toEqual({
      ok: true,
      clauses: [{ fieldId: 'd', op: 'range', min: '2026-01-01' }],
    });
    expect(parseFieldFilters('d:..2026-02-01')).toEqual({
      ok: true,
      clauses: [{ fieldId: 'd', op: 'range', max: '2026-02-01' }],
    });
    expect(parseFieldFilters('b:false')).toEqual({ ok: true, clauses: [{ fieldId: 'b', op: 'bool', bool: false }] });
    expect(parseFieldFilters(' ; f:any ;; ')).toEqual({ ok: true, clauses: [{ fieldId: 'f', op: 'any' }] });
    expect(parseFieldFilters('')).toEqual({ ok: true, clauses: [] });
    expect(encodeFieldFilters([])).toBe('');
  });

  it('rejects malformed clauses and more than FIELD_FILTER_MAX', () => {
    for (const bad of ['f1', ':any', 'f1:', 'f1:..', 'f1:1..2..3', 'f1:none,a', 'f1:a,any', 'f1: , ']) {
      expect(parseFieldFilters(bad), bad).toMatchObject({ ok: false });
    }
    const max = Array.from({ length: FIELD_FILTER_MAX }, (_, i) => `f${i}:any`);
    expect(parseFieldFilters(max.join(';'))).toMatchObject({ ok: true });
    expect(parseFieldFilters([...max, 'x:any'].join(';'))).toEqual({
      ok: false,
      error: `at most ${FIELD_FILTER_MAX} field filters`,
    });
  });

  it('TaskFilterSchema.fields parses the param, treats blank as absent and 400s invalid input', () => {
    expect(TaskFilterSchema.parse({ fields: 'f1:o1,o2' }).fields).toEqual([
      { fieldId: 'f1', op: 'in', values: ['o1', 'o2'] },
    ]);
    expect(TaskFilterSchema.parse({ fields: '' }).fields).toBeUndefined();
    expect(TaskFilterSchema.parse({ fields: ' ;; ' }).fields).toBeUndefined();
    expect(TaskFilterSchema.parse({}).fields).toBeUndefined();
    expect(TaskFilterSchema.safeParse({ fields: 'f1:..' }).success).toBe(false);
    expect(TaskPageQuerySchema.parse({ fields: 'f1:none' }).fields).toEqual([{ fieldId: 'f1', op: 'none' }]);
  });
});

describe('field definition and task input schemas', () => {
  it('CreateFieldInput: options only (and required) for choice types; unique names; none reserved', () => {
    expect(CreateFieldInput.parse({ name: ' Points ', type: 'number', onCard: true })).toEqual({
      name: 'Points',
      type: 'number',
      onCard: true,
    });
    expect(CreateFieldInput.safeParse({ name: 'Severity', type: 'choice' }).success).toBe(false);
    expect(CreateFieldInput.safeParse({ name: 'Severity', type: 'choice', options: [] }).success).toBe(false);
    expect(
      CreateFieldInput.safeParse({ name: 'Severity', type: 'choice', options: [{ name: 'a' }, { name: 'A' }] }).success,
    ).toBe(false);
    expect(CreateFieldInput.safeParse({ name: 'Severity', type: 'choice', options: [{ name: 'None' }] }).success).toBe(
      false,
    );
    expect(CreateFieldInput.safeParse({ name: 'Points', type: 'number', options: [{ name: 'a' }] }).success).toBe(
      false,
    );
    expect(CreateFieldInput.safeParse({ name: 'X', type: 'json' }).success).toBe(false);
    expect(
      CreateFieldInput.parse({
        name: 'Area',
        type: 'multi_choice',
        options: [{ name: 'ui', color: 'blue' }, { name: 'api' }],
      }),
    ).toMatchObject({ type: 'multi_choice', options: [{ name: 'ui', color: 'blue' }, { name: 'api' }] });
  });

  it('UpdateFieldInput is strict (no type) and checks options', () => {
    expect(UpdateFieldInput.parse({ name: 'New', archived: true, position: 2 })).toEqual({
      name: 'New',
      archived: true,
      position: 2,
    });
    expect(UpdateFieldInput.safeParse({ type: 'text' }).success).toBe(false);
    expect(UpdateFieldInput.safeParse({ position: 0 }).success).toBe(false);
    expect(
      UpdateFieldInput.safeParse({
        options: [
          { id: 'o1', name: 'a' },
          { id: 'o1', name: 'b' },
        ],
      }).success,
    ).toBe(false);
    expect(
      UpdateFieldInput.parse({
        options: [
          { id: 'o1', name: 'a' },
          { name: 'b', color: 'red' },
        ],
      }).options,
    ).toHaveLength(2);
  });

  it('CustomFieldSchema: choice types carry options, the others none', () => {
    const base = {
      id: 'f',
      projectId: 'p',
      name: 'F',
      onCard: false,
      inList: false,
      filterable: false,
      required: false,
      position: 1,
      archivedAt: null,
      createdAt: 'x',
      updatedAt: 'x',
    };
    expect(CustomFieldSchema.safeParse({ ...base, type: 'text', options: [] }).success).toBe(true);
    expect(CustomFieldSchema.safeParse({ ...base, type: 'text', options }).success).toBe(false);
    expect(CustomFieldSchema.safeParse({ ...base, type: 'choice', options }).success).toBe(true);
    expect(CustomFieldSchema.safeParse({ ...base, type: 'choice', options: [] }).success).toBe(false);
  });

  it('DefineFieldInput dedupes option names; SetFieldValueInput needs a value (null clears)', () => {
    expect(DefineFieldInput.parse({ projectId: 'p', name: 'Area', options: ['ui', 'UI', 'api'] }).options).toEqual([
      'ui',
      'api',
    ]);
    expect(SetFieldValueInput.parse({ taskId: 't', name: 'Area', value: null })).toEqual({
      taskId: 't',
      name: 'Area',
      value: null,
    });
    expect(SetFieldValueInput.parse({ taskId: 't', name: 'Area', value: ['ui'] }).value).toEqual(['ui']);
    expect(SetFieldValueInput.safeParse({ taskId: 't', name: 'Area' }).success).toBe(false);
  });

  it('task inputs take fieldValues / fields (at most MAX_FIELDS_PER_PROJECT keys, null allowed)', () => {
    const input = CreateTaskInput.parse({
      projectId: 'p',
      title: 'T',
      fieldValues: { f1: 'o1', f2: null },
      fields: { Severity: 'high' },
    });
    expect(input).toMatchObject({ fieldValues: { f1: 'o1', f2: null }, fields: { Severity: 'high' } });
    const tooMany = Object.fromEntries(Array.from({ length: MAX_FIELDS_PER_PROJECT + 1 }, (_, i) => [`f${i}`, 1]));
    expect(UpdateTaskInput.safeParse({ fieldValues: tooMany }).success).toBe(false);
    expect(UpdateTaskInput.parse({ fields: { Due: null } })).toEqual({ fields: { Due: null } });
  });

  it('registers the new search kind and view query key', () => {
    expect(SEARCH_KINDS).toContain('field');
    expect(VIEW_QUERY_KEYS).toContain('fields');
  });
});
