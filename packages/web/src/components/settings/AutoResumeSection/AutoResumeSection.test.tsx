import type { Project } from '@awm/shared';
import { DEFAULT_PROJECT_GATES } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AutoResumeSection, parseWholeNumber } from './AutoResumeSection';

const project = (autoResume: Project['autoResume']): Project => ({
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 45, onTaskDone: true },
  autoResume,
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

const tag = (html: string, id: string) => new RegExp(`<(?:input|button)[^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? '';

describe('AutoResumeSection', () => {
  it('off: inputs are disabled and show the stored values', () => {
    const html = renderStatic(
      <AutoResumeSection project={project({ enabled: false, delayMin: 30, maxAttempts: 2 })} />,
    );
    expect(html).toContain('id="auto-resume"');
    expect(html).toContain('It never asks you.');
    expect(tag(html, 'ar-enabled')).toContain('aria-checked="false"');
    expect(tag(html, 'ar-delay')).toContain('value="30"');
    expect(tag(html, 'ar-delay')).toContain('disabled=""');
    expect(tag(html, 'ar-attempts')).toContain('value="2"');
  });

  it('on: inputs are editable with the server bounds', () => {
    const html = renderStatic(<AutoResumeSection project={project({ enabled: true, delayMin: 5, maxAttempts: 3 })} />);
    expect(tag(html, 'ar-enabled')).toContain('aria-checked="true"');
    expect(tag(html, 'ar-delay')).not.toContain('disabled=""');
    expect(tag(html, 'ar-delay')).toContain('max="10080"');
    expect(tag(html, 'ar-attempts')).toContain('max="10"');
    expect(/<button[^>]*type="submit"[^>]*>Save changes<\/button>/.exec(html)?.[0]).toContain('disabled=""');
  });

  it('parseWholeNumber enforces bounds', () => {
    expect(parseWholeNumber('1', 1, 10)).toBe(1);
    expect(parseWholeNumber('10', 1, 10)).toBe(10);
    for (const bad of ['0', '11', '', '1.5', 'x']) expect(parseWholeNumber(bad, 1, 10)).toBeNull();
  });
});
