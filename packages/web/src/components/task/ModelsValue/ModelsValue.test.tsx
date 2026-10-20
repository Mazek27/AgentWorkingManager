import { describe, expect, it } from 'vitest';
import { ModelsValue } from '@/components/task/ModelsValue';
import { renderStatic } from '@/test/renderStatic';

describe('ModelsValue', () => {
  it('renders nothing without known models', () => {
    expect(renderStatic(<ModelsValue subtasks={[{ model: null }, {}]} />)).toBe('');
  });

  it('renders one counted chip per tier in opus, sonnet, haiku order', () => {
    const html = renderStatic(
      <ModelsValue
        subtasks={[{ model: 'haiku' }, { model: 'claude-sonnet-4-5' }, { model: 'opus' }, { model: 'opus' }]}
      />,
    );
    expect(html).toContain('data-testid="task-models"');
    expect(html).toContain('opus ×2');
    expect(html).toContain('sonnet ×1');
    expect(html).toContain('haiku ×1');
    expect(html.indexOf('opus ×2')).toBeLessThan(html.indexOf('sonnet ×1'));
    expect(html.indexOf('sonnet ×1')).toBeLessThan(html.indexOf('haiku ×1'));
  });
});
