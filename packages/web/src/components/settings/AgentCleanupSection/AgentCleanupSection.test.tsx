import type { Project } from '@awm/shared';
import { DEFAULT_PROJECT_GATES } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentCleanupSection, parseIdleMinutes } from './AgentCleanupSection';

const project = (agentCleanup: Project['agentCleanup']): Project => ({
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: null,
  agentCleanup,
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
  wipLimit: 0,
  definitionOfDone: [],
  reviewRequired: false,
  requireCriteria: false,
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  visibility: 'open',
  prMergeAction: 'none',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
});

const tag = (html: string, id: string) => new RegExp(`<input[^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? '';

describe('AgentCleanupSection', () => {
  it('is the #agents section; when off the minutes and task-done controls are disabled', () => {
    const html = renderStatic(
      <AgentCleanupSection project={project({ enabled: false, idleMinutes: 45, onTaskDone: true })} />,
    );
    expect(html).toContain('id="agents"');
    expect(html).toContain('Automatically clean up the agent list');
    expect(tag(html, 'ac-enabled')).not.toContain('checked=""');
    expect(tag(html, 'ac-minutes')).toContain('value="45"');
    expect(tag(html, 'ac-minutes')).toContain('disabled=""');
    expect(tag(html, 'ac-task-done')).toContain('disabled=""');
    expect(html).toContain('come back automatically');
  });

  it('enabled: controls are editable and reflect the project settings', () => {
    const html = renderStatic(
      <AgentCleanupSection project={project({ enabled: true, idleMinutes: 30, onTaskDone: false })} />,
    );
    expect(tag(html, 'ac-enabled')).toContain('checked=""');
    expect(tag(html, 'ac-minutes')).not.toContain('disabled=""');
    expect(tag(html, 'ac-minutes')).toContain('min="1"');
    expect(tag(html, 'ac-minutes')).toContain('max="10080"');
    expect(tag(html, 'ac-task-done')).not.toContain('checked=""');
    expect(/<button[^>]*type="submit"[^>]*>Save changes<\/button>/.exec(html)?.[0]).toContain('disabled=""');
  });

  it('parseIdleMinutes accepts 1..10080 whole numbers only', () => {
    expect(parseIdleMinutes('1')).toBe(1);
    expect(parseIdleMinutes('10080')).toBe(10080);
    for (const bad of ['0', '10081', '', '1.5', '-3', 'abc']) expect(parseIdleMinutes(bad)).toBeNull();
  });
});
