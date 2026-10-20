import type { CustomFieldWithCount } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { FieldForm } from './FieldForm';
import { FieldsSection, fieldDeleteText, orderFields } from './FieldsSection';

const T = '2026-10-08T00:00:00.000Z';
const field = (
  over: Partial<CustomFieldWithCount> & Pick<CustomFieldWithCount, 'id' | 'name' | 'position'>,
): CustomFieldWithCount =>
  ({
    projectId: 'p1',
    type: 'text',
    options: [],
    onCard: false,
    inList: false,
    filterable: false,
    required: false,
    archivedAt: null,
    createdAt: T,
    updatedAt: T,
    taskCount: 0,
    optionCounts: {},
    ...over,
  }) as CustomFieldWithCount;

const choice = field({
  id: 'f2',
  name: 'Size',
  position: 2,
  type: 'choice',
  options: [
    { id: 'o1', name: 'S', color: 'green' },
    { id: 'o2', name: 'L', color: 'red' },
  ],
  optionCounts: { o1: 0, o2: 4 },
  taskCount: 4,
});
const seed = (fields: CustomFieldWithCount[]) => ({
  data: [[keys.fieldsList('p1', true), fields]] as [readonly unknown[], unknown][],
});

describe('FieldsSection', () => {
  it('is the #fields card with New field and a loading state', () => {
    const html = renderStatic(<FieldsSection projectId="p1" />);
    expect(html).toContain('<section id="fields"');
    expect(html).toContain('>Custom fields</h2>');
    expect(html).toContain('>New field</button>');
    expect(html).toContain('Loading...');
  });

  it('shows the empty text', () => {
    expect(renderStatic(<FieldsSection projectId="p1" />, seed([]))).toContain('No custom fields yet.');
  });

  it('rows: name, type, flag chips, task count, move buttons; the first live row cannot move up', () => {
    const html = renderStatic(
      <FieldsSection projectId="p1" />,
      seed([field({ id: 'f1', name: 'Customer', position: 1, onCard: true, required: true, taskCount: 3 }), choice]),
    );
    expect(html).toContain('Customer');
    expect(html).toContain('>Choice<');
    expect(html).toContain('>On card<');
    expect(html).toContain('>Required<');
    expect(html).toMatch(/<span class="(?![^"]*font-semibold)[^"]*bg-accent-chip[^"]*"[^>]*>On card<\/span>/);
    expect(html).not.toContain('>Filterable<');
    expect(html).toContain('3 tasks');
    expect(html).toContain('data-tip="Edit field"');
    expect(/<button[^>]*aria-label="Move Customer up"[^>]*>/.exec(html)?.[0]).toContain('disabled=""');
    expect(/<button[^>]*aria-label="Move Customer down"[^>]*>/.exec(html)?.[0]).not.toContain('disabled=""');
    expect(html).not.toContain('>Delete<');
  });

  it('archived rows come last with Unarchive and Delete, and no move buttons', () => {
    const archived = field({ id: 'f0', name: 'Old', position: 1, archivedAt: T, taskCount: 2 });
    const html = renderStatic(<FieldsSection projectId="p1" />, seed([archived, choice]));
    expect(html.indexOf('Size')).toBeLessThan(html.indexOf('Old'));
    expect(html).toContain('>archived<');
    expect(html).toContain('>Unarchive<');
    expect(html).toContain('>Delete<');
    expect(html).not.toContain('Move Old');
  });

  it('orders live fields by position, then archived ones; delete text names the task count', () => {
    const a = field({ id: 'a', name: 'A', position: 3 });
    const b = field({ id: 'b', name: 'B', position: 1, archivedAt: T });
    const c = field({ id: 'c', name: 'C', position: 2 });
    expect(orderFields([a, b, c]).map((f) => f.id)).toEqual(['c', 'a', 'b']);
    expect(fieldDeleteText({ name: 'Size', taskCount: 4 })).toBe(
      'Delete field "Size"? Its values on 4 tasks are removed.',
    );
  });
});

describe('FieldForm', () => {
  it('create form: flag toggles, no options editor for a text field, submit disabled without a name', () => {
    const html = renderStatic(<FieldForm projectId="p1" field={null} onDone={() => {}} />);
    expect(html).toContain('id="field-name"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('>On the card<');
    expect(html).not.toContain('aria-label="Options"');
    expect(html).not.toContain('The type cannot change');
    expect(/<button[^>]*type="submit"[^>]*>Create field<\/button>/.exec(html)?.[0]).toContain('disabled=""');
  });

  it('edit form of a choice field: type fixed with a hint, option rows with the clear-on-N-tasks warning', () => {
    const html = renderStatic(<FieldForm projectId="p1" field={choice} onDone={() => {}} />);
    expect(html).toContain('value="Size"');
    expect(html).toContain('The type cannot change');
    expect(/<button[^>]*role="combobox"[^>]*>/.exec(html)?.[0]).toContain('disabled=""');
    expect(html).toContain('aria-label="Options"');
    expect(html).toContain('aria-label="Option 1 name"');
    expect(html).toContain('aria-label="Option 2 name"');
    expect(html).toContain('Removing it clears it on 4 tasks.');
    expect(html).not.toContain('clears it on 0');
    expect(html).toContain('>Add option<');
    expect(html).toContain('aria-label="Remove option 1"');
  });
});
