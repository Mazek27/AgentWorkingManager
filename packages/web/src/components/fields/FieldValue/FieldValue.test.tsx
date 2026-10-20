import type { CustomField } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { FieldChips, FieldValue } from './FieldValue';

const ts = '2026-10-08T00:00:00.000Z';
const base = {
  projectId: 'p1',
  onCard: true,
  inList: true,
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
  options: [
    { id: 'o1', name: 'low', color: 'green' },
    { id: 'o2', name: 'high', color: 'red' },
  ],
};
const note: CustomField = { ...base, id: 'f2', name: 'Note', type: 'text', position: 2, options: [] };
const done: CustomField = { ...base, id: 'f3', name: 'Reviewed', type: 'boolean', position: 3, options: [] };
const pts: CustomField = { ...base, id: 'f4', name: 'Points', type: 'number', position: 4, options: [] };

describe('FieldValue', () => {
  it('renders a choice option as a chip in its label colour', () => {
    const html = renderStatic(<FieldValue field={severity} value="o2" />);
    expect(html).toContain('>high<');
    expect(html).toContain('bg-red-bg');
    expect(html).toContain('aria-label="Severity: high"');
  });

  it('renders Yes / No and truncates long text with the full text as tooltip', () => {
    expect(renderStatic(<FieldValue field={done} value={false} />)).toContain('>No<');
    expect(renderStatic(<FieldValue field={done} value />)).toContain('>Yes<');
    const long = 'x'.repeat(60);
    const html = renderStatic(<FieldValue field={note} value={long} />);
    expect(html).toContain('truncate');
    expect(html).toContain(`data-tip="Note: ${long}"`);
  });

  it('renders nothing for an unset value', () => {
    expect(renderStatic(<FieldValue field={note} value={null} />)).toBe('');
  });
});

describe('FieldChips', () => {
  it('shows at most 3 chips, then +N with the rest in the tooltip', () => {
    const items = [
      { field: severity, value: 'o1' },
      { field: note, value: 'hi' },
      { field: done, value: true },
      { field: pts, value: 5 },
    ];
    const html = renderStatic(<FieldChips items={items} />);
    expect(html).toContain('Severity: low');
    expect(html).toContain('Note: hi');
    expect(html).toContain('Reviewed: Yes');
    expect(html).not.toContain('>Points: 5<');
    expect(html).toContain('+1');
    expect(html).toContain('data-tip="Points: 5"');
    expect(html).toContain('aria-label="1 more fields"');
    expect(html).not.toContain('font-mono');
    expect(html).not.toContain('font-semibold');
    expect(html).not.toContain('shadow-');
  });

  it('renders nothing without items', () => {
    expect(renderStatic(<FieldChips items={[]} />)).toBe('');
  });
});
