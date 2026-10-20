import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TemplateStepItems } from './TemplateStepItems';

describe('TemplateStepItems', () => {
  it('shows model and estimate chips of steps that have them', () => {
    const html = renderStatic(
      <ol>
        <TemplateStepItems
          template={{
            subtasks: ['a', 'b'],
            steps: [
              { title: 'a', estimate: 'S', model: 'haiku' },
              { title: 'b', estimate: null, model: null },
            ],
          }}
        />
      </ol>,
    );
    expect(html).toContain('haiku');
    expect(html).toContain('est S');
    expect(html.match(/<li>/g)).toHaveLength(2);
  });

  it('falls back to subtask titles without steps', () => {
    const html = renderStatic(
      <ol>
        <TemplateStepItems template={{ subtasks: ['x'] }} />
      </ol>,
    );
    expect(html).toContain('<li>x</li>');
  });
});
