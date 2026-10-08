import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EMPTY_SELECT_VALUE, Select, fromSelectValue, selectTriggerVariants, toSelectValue } from './Select';

const AGENTS = [
  { value: '', label: 'Agent: all' },
  { value: 'a1', label: 'worker-1' },
  { value: 'a2', label: 'worker-2' },
] as const;

describe('Select', () => {
  it("maps '' to the sentinel and back (Radix forbids empty item values)", () => {
    expect(toSelectValue('')).toBe(EMPTY_SELECT_VALUE);
    expect(toSelectValue('a1')).toBe('a1');
    expect(fromSelectValue(EMPTY_SELECT_VALUE)).toBe('');
    expect(fromSelectValue('a1')).toBe('a1');
  });

  it("renders a combobox trigger with the selected label, also for the '' option", () => {
    const all = renderToStaticMarkup(<Select aria-label="Agent" value="" onValueChange={() => {}} options={AGENTS} variant="button" />);
    expect(all).toContain('role="combobox"');
    expect(all).toContain('aria-expanded="false"');
    expect(all).toContain('aria-label="Agent"');
    expect(all).toContain('Agent: all');
    expect(all).not.toContain('data-placeholder');
    // Options live in the portalled listbox, not in static markup.
    expect(all).not.toContain('worker-1');

    const one = renderToStaticMarkup(<Select id="task-status" value="a2" onValueChange={() => {}} options={AGENTS} />);
    expect(one).toContain('id="task-status"');
    expect(one).toContain('worker-2');
  });

  it('shows the placeholder (muted) while the value matches no option', () => {
    const html = renderToStaticMarkup(
      <Select aria-label="To" value="" onValueChange={() => {}} options={[{ value: 'x', label: 'X' }]} placeholder="Everyone" />,
    );
    expect(html).toContain('data-placeholder=""');
    expect(html).toContain('Everyone');
    expect(selectTriggerVariants()).toContain('data-[placeholder]:text-muted');
  });

  it('trigger variants: input (field + chevron), button (BoardFilters), link (btnLink, no chevron)', () => {
    const input = renderToStaticMarkup(<Select aria-label="S" value="a1" onValueChange={() => {}} options={AGENTS} size="sm" />);
    expect(input).toContain('border-line-input');
    expect(input).toContain('py-[7px] text-[13px]');
    expect(input).toContain('<svg');
    expect(selectTriggerVariants({ variant: 'button' })).toContain('px-3 py-[7px] text-[13px] font-medium');
    const link = renderToStaticMarkup(
      <Select aria-label="Add dependency" value="" onValueChange={() => {}} options={AGENTS.slice(1)} variant="link" placeholder="Add dependency" />,
    );
    expect(link).toContain('text-accent-text');
    expect(link).not.toContain('<svg');
  });
});
