import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MultiSelect, multiSelectSummary } from './MultiSelect';

const TASKS = [
  { value: 't1', label: 'Fix login' },
  { value: 't2', label: 'Add export' },
  { value: 't3', label: 'Write docs' },
];

describe('MultiSelect', () => {
  it('summary: count with a noun, the single label, or "N selected"; empty = ""', () => {
    expect(multiSelectSummary(TASKS, [], 'task')).toBe('');
    expect(multiSelectSummary(TASKS, ['t1'], 'task')).toBe('1 task');
    expect(multiSelectSummary(TASKS, ['t1', 't3'], 'task')).toBe('2 tasks');
    expect(multiSelectSummary(TASKS, ['t2'])).toBe('Add export');
    expect(multiSelectSummary(TASKS, ['t2', 't3'])).toBe('2 selected');
    expect(multiSelectSummary(TASKS, ['t1', 't2'], ['entry', 'entries'])).toBe('2 entries');
    // Unknown values are not counted.
    expect(multiSelectSummary(TASKS, ['gone'], 'task')).toBe('');
  });

  it('renders a popover trigger with the input look, the summary and a chevron; the list is portalled', () => {
    const html = renderToStaticMarkup(
      <MultiSelect
        id="nt-deps"
        aria-label="Blocked by"
        options={TASKS}
        value={['t1', 't2']}
        onValueChange={() => {}}
        noun="task"
        placeholder="None"
      />,
    );
    expect(html).toMatch(/^<button/);
    expect(html).toContain('id="nt-deps"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Blocked by"');
    expect(html).toContain('2 tasks');
    expect(html).toContain('border-line-input');
    expect(html).toContain('<svg');
    expect(html).not.toContain('data-placeholder');
    expect(html).not.toContain('Fix login');
  });

  it('shows the placeholder (muted) when nothing is picked', () => {
    const html = renderToStaticMarkup(
      <MultiSelect
        aria-label="Blocked by"
        options={TASKS}
        value={[]}
        onValueChange={() => {}}
        noun="task"
        placeholder="None"
      />,
    );
    expect(html).toContain('data-placeholder=""');
    expect(html).toContain('>None<');
  });

  it('open is controlled when given', () => {
    const html = renderToStaticMarkup(
      <MultiSelect
        aria-label="Blocked by"
        options={TASKS}
        value={[]}
        onValueChange={() => {}}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(html).toContain('aria-expanded="true"');
  });
});
