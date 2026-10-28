import { DEFAULT_PROJECT_GATES, type Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ProjectKeyForm, projectKeyProblem } from './ProjectKeyForm';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  key: 'AWM',
  rootPath: '/code/awm',
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
  definitionOfDone: [],
  wipLimit: 0,
  reviewRequired: false,
  requireCriteria: false,
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  visibility: 'open',
  prMergeAction: 'none',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const save = (html: string) => /<button[^>]*type="submit"[^>]*>Save key<\/button>/.exec(html)?.[0];

describe('ProjectKeyForm', () => {
  it('shows the key, the rename warning and a disabled Save while unchanged', () => {
    const html = renderStatic(<ProjectKeyForm project={project} />);
    expect(html).toContain('id="project-key"');
    expect(html).toContain('value="AWM"');
    expect(html).toContain('stop matching');
    expect(save(html)).toContain('disabled');
  });

  it('renders as a plain block (no section card) when embedded in another card', () => {
    const html = renderStatic(<ProjectKeyForm project={project} embedded />);
    expect(html).toContain('id="project-key"');
    expect(html).not.toContain('<section');
    expect(html).toContain('>Project key</h3>');
    expect(save(html)).toContain('disabled');
  });

  it('starts empty with a hint on an older server (key null) and Save stays disabled until typed', () => {
    const html = renderStatic(<ProjectKeyForm project={{ ...project, key: null }} />);
    expect(html).toContain('value=""');
    expect(html).toContain('has not assigned a key');
    expect(save(html)).toContain('disabled');
  });

  it('validates the key grammar', () => {
    expect(projectKeyProblem('AWM')).toBeNull();
    expect(projectKeyProblem('')).toBeNull();
    expect(projectKeyProblem('A')).not.toBeNull();
    expect(projectKeyProblem('1AB')).not.toBeNull();
    expect(projectKeyProblem('ABCDEFGHIJK')).not.toBeNull();
    expect(projectKeyProblem('A-B')).not.toBeNull();
  });
});
