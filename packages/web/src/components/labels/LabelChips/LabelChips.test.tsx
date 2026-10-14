import type { TaskLabelRef } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { LabelChips } from './LabelChips';

const labels = ['a', 'b', 'c', 'd', 'e'].map((name, i): TaskLabelRef => ({ id: `l${i}`, name, color: 'red' }));

describe('LabelChips', () => {
  it('shows 3 labels as Meta chips, then a neutral +N chip listing the rest', () => {
    const html = renderStatic(<LabelChips labels={labels} />);
    expect(html).toContain('aria-label="Label: c"');
    expect(html).not.toContain('aria-label="Label: d"');
    expect(html).toContain('>+2<');
    expect(html).toContain('data-tip="d, e"');
    expect(html).toContain('aria-label="2 more labels"');
    expect(html).toContain('bg-chip text-fg-body');
    expect(html).not.toContain('font-mono');
    expect(html).not.toContain('font-semibold');
    expect(html).not.toContain('shadow-');
    expect(html).not.toContain('<svg');
  });

  it('shows no +N chip when everything fits', () => {
    expect(renderStatic(<LabelChips labels={labels.slice(0, 3)} />)).not.toContain('+');
  });
});
