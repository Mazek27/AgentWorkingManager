import { describe, expect, it } from 'vitest';
import type { TaskTemplate } from '@awm/shared';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { TemplatesSection } from './TemplatesSection';

const template = (id: string, name: string, subtasks: string[]): TaskTemplate => ({
  id,
  projectId: 'p1',
  name,
  description: null,
  subtasks,
  labels: [],
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
});

describe('TemplatesSection', () => {
  it('is the #templates card with the New template action and a loading state', () => {
    const html = renderStatic(<TemplatesSection projectId="p1" />);
    expect(html).toContain('<section id="templates"');
    expect(html).toContain('>Task templates</h2>');
    expect(html).toContain('>New template</button>');
    expect(html).toContain('Loading...');
  });

  it('shows the empty text, then one row per template with its step count', () => {
    expect(renderStatic(<TemplatesSection projectId="p1" />, { data: [[keys.templates('p1'), []]] })).toContain('No templates yet.');
    const html = renderStatic(<TemplatesSection projectId="p1" />, {
      data: [[keys.templates('p1'), [template('t1', 'feature', ['a', 'b', 'c']), template('t2', 'bug', ['a'])]]],
    });
    expect(html).toContain('feature');
    expect(html).toContain('3 steps');
    expect(html).toContain('1 step<');
    expect(html).toContain('data-tip="Edit template"');
  });
});
