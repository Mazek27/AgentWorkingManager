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

describe('PrioritySelect with a none option', () => {
  it('shows the none label when the value is null and lists the priorities', () => {
    const html = renderStatic(<PrioritySelect noneLabel="Default" value={null} onValueChange={() => {}} />);
    expect(html).toMatch(/<span style="pointer-events:none">Default<\/span>/);
    for (const label of ['P0 Urgent', 'P1 High', 'P2 Normal', 'P3 Low']) expect(html).toContain(label);
  });

  it('shows the selected priority when set', () => {
    const html = renderStatic(<PrioritySelect noneLabel="Default" value="p0" onValueChange={() => {}} />);
    expect(html).toMatch(/<span style="pointer-events:none">P0 Urgent<\/span>/);
  });
});
