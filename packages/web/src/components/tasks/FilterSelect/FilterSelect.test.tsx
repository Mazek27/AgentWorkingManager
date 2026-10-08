import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FilterSelect } from './FilterSelect';

const OPTIONS = [
  { value: '', label: 'Agent: all' },
  { value: 'a1', label: 'Agent: a-very-long-agent-name' },
] as const;

describe('FilterSelect', () => {
  it("shows the selected label (also for '') on a combobox trigger, sized by every option like a native select", () => {
    const html = renderToStaticMarkup(
      <FilterSelect aria-label="Agent" variant="button" value="" onValueChange={() => {}} options={OPTIONS} className="max-w-48" />,
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-label="Agent"');
    expect(html).toContain('leading-[19px]');
    expect(html).toContain('max-w-48');
    // Every label sits invisibly in the sizing grid; the selected one is the visible value.
    expect(html).toContain('<span aria-hidden="true" class="invisible col-start-1 row-start-1">Agent: a-very-long-agent-name</span>');
    expect(html).toMatch(/class="col-start-1 row-start-1 min-w-0 truncate"><span[^>]*>Agent: all<\/span>/);
  });
});
