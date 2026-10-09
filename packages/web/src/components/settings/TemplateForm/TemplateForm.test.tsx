import { describe, expect, it } from 'vitest';
import type { TaskTemplate } from '@awm/shared';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { TemplateForm } from './TemplateForm';

const template: TaskTemplate = {
  id: 't1',
  projectId: 'p1',
  name: 'feature',
  description: 'New feature steps',
  subtasks: ['Run tests', 'Update docs'],
  labels: ['bug'],
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

describe('TemplateForm', () => {
  it('create form: empty fields, no Delete, submit disabled until a name and a step are given', () => {
    const html = renderStatic(<TemplateForm projectId="p1" template={null} onDone={() => {}} />);
    expect(html).toContain('id="tpl-name"');
    expect(html).toContain('Steps (one per line, max');
    expect(html).not.toContain('>Delete<');
    const submit = /<button[^>]*type="submit"[^>]*>Create template<\/button>/.exec(html)?.[0];
    expect(submit).toContain('disabled=""');
    expect(html).toContain('>Back</button>');
  });

  it('edit form: prefilled name, description and steps, with Delete and an enabled Save', () => {
    const html = renderStatic(<TemplateForm projectId="p1" template={template} onDone={() => {}} />);
    expect(html).toContain('value="feature"');
    expect(html).toContain('value="New feature steps"');
    expect(html).toContain('Run tests\nUpdate docs</textarea>');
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
});
