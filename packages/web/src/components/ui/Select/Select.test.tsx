import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { inputVariants } from '@/components/ui/Input';
import { EMPTY_SELECT_VALUE, fromSelectValue, Select, selectTriggerVariants, toSelectValue } from './Select';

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
    const all = renderToStaticMarkup(
      <Select aria-label="Agent" value="" onValueChange={() => {}} options={AGENTS} variant="button" />,
    );
    expect(all).toContain('role="combobox"');
    expect(all).toContain('aria-expanded="false"');
    expect(all).toContain('aria-label="Agent"');
    expect(all).toContain('Agent: all');
    expect(all).not.toContain('data-placeholder');
    // Options live in the portalled listbox, not in static markup.
    expect(all).not.toContain('role="option"');

    const one = renderToStaticMarkup(<Select id="task-status" value="a2" onValueChange={() => {}} options={AGENTS} />);
    expect(one).toContain('id="task-status"');
    expect(one).toContain('worker-2');
  });

  it('shows the placeholder (muted) while the value matches no option', () => {
    const html = renderToStaticMarkup(
      <Select
        aria-label="To"
        value=""
        onValueChange={() => {}}
        options={[{ value: 'x', label: 'X' }]}
        placeholder="Everyone"
      />,
    );
    expect(html).toContain('data-placeholder=""');
    expect(html).toContain('Everyone');
    expect(selectTriggerVariants()).toContain('data-[placeholder]:text-muted');
  });

  it('trigger variants: input (field + chevron), button (BoardFilters), link (btnLink, no chevron)', () => {
    const input = renderToStaticMarkup(
      <Select aria-label="S" value="a1" onValueChange={() => {}} options={AGENTS} size="sm" />,
    );
    expect(input).toContain('border-line-input');
    expect(input).toContain('py-[5.5px]');
    expect(input).toContain('text-[13px]');
    expect(input).toContain('<svg');
    expect(selectTriggerVariants({ variant: 'button' })).toContain('px-3 py-[7px] text-[13px] font-medium');
    const link = renderToStaticMarkup(
      <Select
        aria-label="Add dependency"
        value=""
        onValueChange={() => {}}
        options={AGENTS.slice(1)}
        variant="link"
        placeholder="Add dependency"
      />,
    );
    expect(link).toContain('text-accent-text');
    expect(link).not.toContain('<svg');
  });

  it('is as wide as its widest option by default, like a native select (ex tasks/FilterSelect)', () => {
    const options = [
      { value: '', label: 'Agent: all' },
      { value: 'a1', label: 'Agent: a-very-long-agent-name' },
    ];
    const html = renderToStaticMarkup(
      <Select
        aria-label="Agent"
        variant="button"
        value=""
        onValueChange={() => {}}
        options={options}
        className="max-w-48"
      />,
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('max-w-48');
    // Every label sits invisibly in the sizing grid; the selected one is the visible value.
    expect(html).toContain(
      '<span aria-hidden="true" class="invisible col-start-1 row-start-1">Agent: a-very-long-agent-name</span>',
    );
    expect(html).toMatch(/class="col-start-1 row-start-1 min-w-0 truncate"><span[^>]*>Agent: all<\/span>/);
    // fit="content" (and the link variant) size to the selected label only.
    const content = renderToStaticMarkup(
      <Select aria-label="Agent" value="" onValueChange={() => {}} options={options} fit="content" />,
    );
    expect(content).not.toContain('a-very-long-agent-name');
  });

  it('13px triggers have the native select line (19px); 13px inputs keep the text-sm ratio', () => {
    expect(selectTriggerVariants({ size: 'sm' })).toContain('leading-[19px]');
    expect(selectTriggerVariants({ size: 'sm' })).not.toContain('leading-[calc');
    expect(selectTriggerVariants({ variant: 'button' })).toContain('leading-[19px]');
    expect(selectTriggerVariants()).not.toContain('leading-');
    expect(inputVariants({ size: 'sm' })).toContain('text-[13px] leading-[calc(1.25/0.875)]');
  });

  it('triggerPrefix precedes the value in the trigger only; open makes the trigger expanded', () => {
    const html = renderToStaticMarkup(
      <Select
        aria-label="Agent"
        triggerPrefix="Agent: "
        value="a1"
        onValueChange={() => {}}
        options={AGENTS}
        variant="button"
        fit="content"
      />,
    );
    expect(html).toMatch(/min-w-0 truncate">Agent: <span[^>]*>worker-1</);
    const open = renderToStaticMarkup(
      <Select aria-label="Agent" value="a1" onValueChange={() => {}} options={AGENTS} open onOpenChange={() => {}} />,
    );
    expect(open).toContain('aria-expanded="true"');
  });
});
