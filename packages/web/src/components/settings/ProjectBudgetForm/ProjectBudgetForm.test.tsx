import type { Project } from '@awm/shared';
import { DEFAULT_AUTO_RESUME, DEFAULT_PROJECT_GATES } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ProjectBudgetForm } from './ProjectBudgetForm';

const project = {
  id: 'p1',
  name: 'P',
  rootPath: '/x',
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  definitionOfDone: [],
  wipLimit: 0,
  reviewRequired: false,
  requireCriteria: false,
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  visibility: 'open',
  prMergeAction: 'none',
  autoResume: DEFAULT_AUTO_RESUME,
  budgetUsd: null,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
} as Project;

describe('ProjectBudgetForm', () => {
  it('labels the field, starts empty and keeps Save disabled while unchanged', () => {
    const html = renderStatic(<ProjectBudgetForm project={project} />);
    expect(html).toMatch(/<label[^>]*for="g-budget"[^>]*>Default budget per task \(USD\)<\/label>/);
    expect(html).toContain('id="g-budget"');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Save budget<\/button>/);
  });

  it('prefills the project default', () => {
    const html = renderStatic(<ProjectBudgetForm project={{ ...project, budgetUsd: 7.5 }} />);
    expect(html).toContain('value="7.5"');
  });
});
