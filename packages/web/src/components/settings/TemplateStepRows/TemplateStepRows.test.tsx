import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { stepRowsOf, stepSpecs, TemplateStepRows } from './TemplateStepRows';

describe('TemplateStepRows', () => {
  it('stepRowsOf falls back to subtasks; stepSpecs drops empty titles and null fields', () => {
    expect(stepRowsOf({ subtasks: ['a'] })).toEqual([{ title: 'a', estimate: null, model: null }]);
    expect(
      stepSpecs([
        { title: ' x ', estimate: 'M', model: 'opus' },
        { title: '  ', estimate: null, model: null },
        { title: 'y', estimate: null, model: null },
      ]),
    ).toEqual([{ title: 'x', estimate: 'M', model: 'opus' }, { title: 'y' }]);
  });

  it('renders a row per step with title, estimate, model and remove, plus Add step', () => {
    const html = renderStatic(
      <TemplateStepRows
        id="s"
        onChange={() => {}}
        rows={[
          { title: 'Run tests', estimate: 'M', model: 'sonnet' },
          { title: 'Docs', estimate: null, model: null },
        ]}
      />,
    );
    expect(html).toContain('value="Run tests"');
    expect(html).toContain('aria-label="Step 2 title"');
    expect(html).toContain('aria-label="Step 1 estimate"');
    expect(html).toContain('aria-label="Step 1 model"');
    expect(html).toContain('aria-label="Remove step 2"');
    expect(html).toContain('sonnet');
    expect(html).toContain('>Add step</button>');
  });
});
