import type { TaskTemplate } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { TemplateForm } from './TemplateForm';

const template: TaskTemplate = {
  id: 't1',
  projectId: 'p1',
  name: 'feature',
  description: 'New feature steps',
  subtasks: ['Run tests', 'Update docs'],
  params: [],
  verification: [],
  steps: [
    { title: 'Run tests', estimate: 'M', model: 'sonnet' },
    { title: 'Update docs', estimate: null, model: null },
  ],
  labels: ['bug'],
  taskDescription: 'Do the **thing**',
  criteria: ['Tests pass', 'Docs updated'],
  priority: 'p1',
  estimate: 'M',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

describe('TemplateForm', () => {
  it('create form: empty fields, no Delete, submit disabled until a name and a step are given', () => {
    const html = renderStatic(<TemplateForm projectId="p1" template={null} onDone={() => {}} />);
    expect(html).toContain('id="tpl-name"');
    expect(html).toContain('Steps (max');
    expect(html).not.toContain('>Delete<');
    const submit = /<button[^>]*type="submit"[^>]*>Create template<\/button>/.exec(html)?.[0];
    expect(submit).toContain('disabled=""');
    expect(html).toContain('>Back</button>');
  });

  it('edit form: prefilled name, description and steps, with Delete and an enabled Save', () => {
    const html = renderStatic(<TemplateForm projectId="p1" template={template} onDone={() => {}} />);
    expect(html).toContain('value="feature"');
    expect(html).toContain('value="New feature steps"');
    expect(html).toContain('value="Run tests"');
    expect(html).toContain('value="Update docs"');
    expect(html).toContain('aria-label="Step 1 estimate"');
    expect(html).toContain('aria-label="Step 1 model"');
    expect(html).toContain('>sonnet<');
    expect(html).toContain('>Add step</button>');
    expect(html).toContain('>Delete</button>');
    const submit = /<button[^>]*type="submit"[^>]*>Save<\/button>/.exec(html)?.[0];
    expect(submit).toBeDefined();
    expect(submit).not.toContain('disabled=""');
  });

  it('shows the Labels multi-select only when the project has labels (or the template carries some)', () => {
    const create = renderStatic(<TemplateForm projectId="p1" template={null} onDone={() => {}} />);
    expect(create).not.toContain('aria-label="Template labels"');
    const label = { id: 'l1', projectId: 'p1', name: 'bug', color: 'red', taskCount: 0, createdAt: '', updatedAt: '' };
    const withLabels = renderStatic(<TemplateForm projectId="p1" template={null} onDone={() => {}} />, {
      data: [[keys.labels('p1'), [label]]],
    });
    expect(withLabels).toContain('aria-label="Template labels"');
    expect(withLabels).toContain('>No labels<');
    const edit = renderStatic(<TemplateForm projectId="p1" template={template} onDone={() => {}} />, {
      data: [[keys.labels('p1'), [label]]],
    });
    expect(edit).toMatch(/aria-label="Template labels"[^>]*>.*1 label/);
  });

  it('create form shows the task fields empty with a Default priority', () => {
    const html = renderStatic(<TemplateForm projectId="p1" template={null} onDone={() => {}} />);
    expect(html).toContain('Task description (Markdown)');
    expect(html).toContain('Acceptance criteria (one per line, max 50)');
    expect(html).toContain('Used when a task is created from this template without its own description.');
    expect(html).toMatch(/<span style="pointer-events:none">Default<\/span>/);
    expect(html).toContain('id="tpl-estimate"');
    expect(html).not.toContain('At most 50 criteria.');
  });

  it('edit form prefills description, criteria, priority and estimate', () => {
    const html = renderStatic(<TemplateForm projectId="p1" template={template} onDone={() => {}} />);
    expect(html).toContain('Do the **thing**</textarea>');
    expect(html).toContain('Tests pass\nDocs updated</textarea>');
    expect(html).toMatch(/<span style="pointer-events:none">P1 High<\/span>/);
  });

  it('too many criteria shows the error and disables Save', () => {
    const many = { ...template, criteria: Array.from({ length: 51 }, (_, i) => `c${i}`) };
    const html = renderStatic(<TemplateForm projectId="p1" template={many} onDone={() => {}} />);
    expect(html).toContain('At most 50 criteria.');
    const submit = /<button[^>]*type="submit"[^>]*>Save<\/button>/.exec(html)?.[0];
    expect(submit).toContain('disabled=""');
  });
});

describe('TemplateForm params and verification', () => {
  it('shows the parameter and verification editors prefilled from the template', () => {
    const html = renderStatic(
      <TemplateForm
        projectId="p1"
        template={{ ...template, params: [{ name: 'version', required: true }], verification: ['Tests green'] }}
        onDone={() => {}}
      />,
    );
    expect(html).toContain('{{name}}');
    expect(html).toContain('value="version"');
    expect(html).toContain('value="Tests green"');
  });
});
