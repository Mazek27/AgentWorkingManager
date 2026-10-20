import type { CustomField } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { FieldValueEditor } from './FieldValueEditor';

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
const field = (type: CustomField['type'], extra: Partial<CustomField> = {}): CustomField =>
  ({
    ...base,
    id: 'f1',
    name: 'Thing',
    position: 1,
    type,
    options:
      type === 'choice' || type === 'multi_choice'
        ? [
            { id: 'o1', name: 'low', color: 'green' },
            { id: 'o2', name: 'high', color: 'red' },
          ]
        : [],
    ...extra,
  }) as CustomField;

const render = (f: CustomField, value: Parameters<typeof FieldValueEditor>[0]['value'] = null, disabled = false) =>
  renderStatic(<FieldValueEditor id="ed" field={f} value={value} onChange={() => {}} disabled={disabled} />);

describe('FieldValueEditor', () => {
  it('renders an input per text / number / date type with the current value', () => {
    expect(render(field('text'), 'hello')).toMatch(
      /<input[^>]*type="text"[^>]*value="hello"|<input[^>]*value="hello"[^>]*type="text"/,
    );
    expect(render(field('number'), 12)).toContain('type="number"');
    expect(render(field('date'), '2026-10-08')).toContain('type="date"');
    expect(render(field('date'), '2026-10-08')).toContain('value="2026-10-08"');
  });

  it('renders a select for choice (with the option name) and a multi-select trigger for multi_choice', () => {
    const choice = render(field('choice'), 'o2');
    expect(choice).toContain('role="combobox"');
    expect(choice).toContain('high');
    const multi = render(field('multi_choice'), ['o1', 'o2']);
    expect(multi).toContain('aria-haspopup="dialog"');
    expect(multi).toContain('2 selected');
  });

  it('renders a pressed Yes toggle for true and No for false / unset', () => {
    expect(render(field('boolean'), true)).toMatch(/aria-pressed="true"[^>]*>Yes</);
    expect(render(field('boolean'), false)).toMatch(/aria-pressed="false"[^>]*>No</);
    expect(render(field('boolean'))).toContain('>No<');
  });

  it('offers Clear only for a non-required field with a value', () => {
    expect(render(field('text'), 'x')).toContain('aria-label="Clear Thing"');
    expect(render(field('text'))).not.toContain('Clear Thing');
    expect(render(field('text', { required: true }), 'x')).not.toContain('Clear Thing');
  });

  it('disables the controls', () => {
    expect(render(field('text'), 'x', true)).toContain('disabled=""');
  });
});
