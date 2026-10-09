import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { PrioritySelect } from './PrioritySelect';

describe('PrioritySelect', () => {
  it('is a combobox trigger showing the selected priority', () => {
    const html = renderStatic(<PrioritySelect id="prio" value="p1" onValueChange={() => {}} />);
    expect(html).toMatch(/role="combobox"[^>]*id="prio"|id="prio"[^>]*role="combobox"/);
    // The selected label is shown; every option sits invisibly in the sizing grid (widest fit).
    expect(html).toMatch(/<span style="pointer-events:none">P1 High<\/span>/);
    for (const label of ['P0 Urgent', 'P2 Normal', 'P3 Low']) expect(html).toContain(label);
  });

  it('can be disabled', () => {
    const html = renderStatic(<PrioritySelect value="p2" onValueChange={() => {}} disabled />);
    expect(html).toContain('P2 Normal');
    expect(html).toContain('disabled=""');
  });
});
