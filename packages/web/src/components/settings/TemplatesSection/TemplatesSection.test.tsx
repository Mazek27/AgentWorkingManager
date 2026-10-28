import type { TaskTemplate } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { TemplatesSection } from './TemplatesSection';

const template = (id: string, name: string, subtasks: string[], extra: Partial<TaskTemplate> = {}): TaskTemplate => ({
  id,
  projectId: 'p1',
  name,
  description: null,
  subtasks,
  steps: subtasks.map((title) => ({ title, estimate: null, model: null })),
  labels: [],
  taskDescription: null,
  criteria: [],
  params: [],
  verification: [],
  priority: null,
  estimate: null,
  ...extra,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
});

describe('TemplatesSection', () => {
  it('lists steps with model and estimate chips when set', () => {
    const t = template('t1', 'feature', ['Run tests'], {
      steps: [{ title: 'Run tests', estimate: 'M', model: 'opus' }],
    });
    const html = renderStatic(<TemplatesSection projectId="p1" />, { data: [[keys.templates('p1'), [t]]] });
    expect(html).toContain('Run tests');
    expect(html).toContain('opus');
    expect(html).toContain('est M');
  });

  it('is the #templates card with the New template action and a loading state', () => {
    const html = renderStatic(<TemplatesSection projectId="p1" />);
    expect(html).toContain('<section id="templates"');
    expect(html).toContain('>Task templates</h2>');
    expect(html).toContain('>New template</button>');
    expect(html).toContain('Loading...');
  });

  it('shows the empty text, then one row per template with its step count', () => {
    expect(renderStatic(<TemplatesSection projectId="p1" />, { data: [[keys.templates('p1'), []]] })).toContain(
      'No templates yet.',
    );
    const html = renderStatic(<TemplatesSection projectId="p1" />, {
      data: [[keys.templates('p1'), [template('t1', 'feature', ['a', 'b', 'c']), template('t2', 'bug', ['a'])]]],
    });
    expect(html).toContain('feature');
    expect(html).toContain('3 steps');
    expect(html).toContain('1 step<');
    expect(html).toContain('data-tip="Edit template"');
  });

  it('suffixes the row with the criteria, priority and estimate when set', () => {
    const html = renderStatic(<TemplatesSection projectId="p1" />, {
      data: [
        [
          keys.templates('p1'),
          [
            template('t1', 'feature', ['a', 'b'], { criteria: ['x', 'y', 'z'], priority: 'p1', estimate: 'M' }),
            template('t2', 'chore', ['a'], { estimate: 90 }),
            template('t3', 'plain', ['a', 'b']),
          ],
        ],
      ],
    });
    expect(html).toContain('2 steps · 3 criteria · P1 · M<');
    expect(html).toContain('1 step · 1h30<');
    expect(html).toContain('2 steps<');
  });

  it('shows the pre-fill fields in the intro text', () => {
    const html = renderStatic(<TemplatesSection projectId="p1" />);
    expect(html).toContain('pre-fills the task description, acceptance criteria, priority and estimate');
  });
});
