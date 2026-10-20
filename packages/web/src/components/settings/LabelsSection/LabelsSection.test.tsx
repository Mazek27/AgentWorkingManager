import type { LabelWithCount } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { LabelForm, labelDeleteText } from './LabelForm';
import { LabelsSection } from './LabelsSection';

const label = (id: string, name: string, color: LabelWithCount['color'], taskCount: number): LabelWithCount => ({
  id,
  projectId: 'p1',
  name,
  color,
  taskCount,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
});

describe('LabelsSection', () => {
  it('is the #labels card with the New label action and a loading state', () => {
    const html = renderStatic(<LabelsSection projectId="p1" />);
    expect(html).toContain('<section id="labels"');
    expect(html).toContain('>Labels</h2>');
    expect(html).toContain('>New label</button>');
    expect(html).toContain('Loading...');
  });

  it('shows the empty text, then one row per label with its chip and task count', () => {
    expect(renderStatic(<LabelsSection projectId="p1" />, { data: [[keys.labels('p1'), []]] })).toContain(
      'No labels yet.',
    );
    const html = renderStatic(<LabelsSection projectId="p1" />, {
      data: [[keys.labels('p1'), [label('l1', 'bug', 'red', 3), label('l2', 'docs', 'teal', 1)]]],
    });
    expect(html).toContain('aria-label="Label: bug"');
    expect(html).toContain('bg-red-bg text-red-text');
    expect(html).toContain('bg-label-teal-bg text-label-teal-fg');
    expect(html).toContain('3 tasks');
    expect(html).toContain('1 task<');
    expect(html).toContain('data-tip="Edit label"');
  });
});

describe('LabelForm', () => {
  it('create form: first unused colour preselected, 12 named swatches, no Delete, submit disabled without a name', () => {
    const html = renderStatic(<LabelForm projectId="p1" label={null} onDone={() => {}} />, {
      data: [[keys.labels('p1'), [label('l1', 'bug', 'gray', 0)]]],
    });
    expect(html).toContain('id="label-name"');
    expect(html.match(/role="radio"/g)).toHaveLength(12);
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="red"|aria-label="red"[^>]*aria-checked="true"/);
    expect(html).not.toContain('>Delete<');
    expect(/<button[^>]*type="submit"[^>]*>Create label<\/button>/.exec(html)?.[0]).toContain('disabled=""');
  });

  it('edit form: prefilled name and colour, Delete, preview chip', () => {
    const html = renderStatic(<LabelForm projectId="p1" label={label('l1', 'bug', 'violet', 2)} onDone={() => {}} />);
    expect(html).toContain('value="bug"');
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="violet"|aria-label="violet"[^>]*aria-checked="true"/);
    expect(html).toContain('bg-purple-chip text-purple-text');
    expect(html).toContain('>Delete</button>');
  });

  it('delete text says how many tasks lose the label', () => {
    expect(labelDeleteText({ name: 'bug', taskCount: 2 })).toBe('Delete label "bug"? It is removed from 2 tasks.');
    expect(labelDeleteText({ name: 'bug', taskCount: 0 })).toBe('Delete label "bug"?');
  });
});
