import type { TaskTemplate } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TemplatePreview } from './TemplatePreview';

const ts = '2026-10-08T00:00:00.000Z';
const tpl = (over: Partial<TaskTemplate> = {}): TaskTemplate => ({
  id: 'tp1',
  projectId: 'p1',
  name: 'Release',
  description: 'Cut a release',
  subtasks: ['Bump version', 'Tag'],
  params: [],
  verification: [],
  steps: [
    { title: 'Bump version', estimate: null, model: null },
    { title: 'Tag', estimate: null, model: null },
  ],
  labels: ['ops', 'release'],
  taskDescription: 'Do the release',
  criteria: ['Tests green', 'Changelog updated'],
  priority: 'p1',
  estimate: 'M',
  createdAt: ts,
  updatedAt: ts,
  ...over,
});

const render = (t: TaskTemplate) => renderStatic(<TemplatePreview template={t} />);

describe('TemplatePreview', () => {
  it('shows description, labels, criteria and steps', () => {
    const html = render(tpl());
    expect(html).toContain('data-testid="template-preview"');
    expect(html).toContain('Cut a release');
    expect(html).toContain('Adds labels: ops, release');
    expect(html).toContain('Adds 2 acceptance criteria:');
    expect(html).toContain('<li>Tests green</li>');
    expect(html).toContain('<li>Changelog updated</li>');
    expect(html).toContain('<ol');
    expect(html).toContain('<li>Bump version</li>');
    expect(html).toContain('<li>Tag</li>');
  });

  it('wraps long unbroken words inside the dialog', () => {
    expect(render(tpl())).toContain('break-words');
  });

  it('omits empty description, labels and criteria', () => {
    const html = render(tpl({ description: null, labels: [], criteria: [] }));
    expect(html).not.toContain('Adds labels');
    expect(html).not.toContain('acceptance criteri');
    expect(html).not.toContain('<ul');
    expect(html).not.toContain('Cut a release');
    expect(html).toContain('template step');
  });

  it('uses the singular for one criterion', () => {
    expect(render(tpl({ criteria: ['Only one'] }))).toContain('Adds 1 acceptance criterion:');
  });
});

describe('TemplatePreview params and verification', () => {
  it('lists params placeholders and Verify items last', () => {
    const html = render(tpl({ params: [{ name: 'version', required: true }], verification: ['Tests green'] }));
    expect(html).toContain('Parameters:');
    expect(html).toContain('{{version}}');
    expect(html).toContain('Verify: Tests green');
    expect(html.indexOf('Tag')).toBeLessThan(html.indexOf('Verify: Tests green'));
  });
});
