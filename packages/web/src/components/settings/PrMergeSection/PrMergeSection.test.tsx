import { DEFAULT_PROJECT_GATES, type GithubStatus, type Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { mergeActionHint, mergeActionOptions, PrMergeSection } from './PrMergeSection';

const project = (extra: Partial<Project> = {}): Project => ({
  id: 'p1',
  name: 'AWM',
  rootPath: null,
  rootPaths: [],
  repoUrl: null,
  githubRepo: 'o/r',
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
  definitionOfDone: [],
  wipLimit: 0,
  reviewRequired: false,
  requireCriteria: false,
  visibility: 'open',
  prMergeAction: 'none',
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
  ...extra,
});

const ok: GithubStatus = { enabled: true, configured: true, tokenSource: 'env', reason: null };
const none: GithubStatus = { enabled: true, configured: false, tokenSource: null, reason: 'not configured' };

describe('PrMergeSection', () => {
  it('offers in_review only with the review gate', () => {
    expect(mergeActionOptions(false).find((o) => o.value === 'in_review')?.disabled).toBe(true);
    expect(mergeActionOptions(true).find((o) => o.value === 'in_review')?.disabled).toBe(false);
    expect(mergeActionOptions(false).map((o) => o.value)).toEqual(['none', 'in_review', 'done']);
  });

  it('explains what a merge does, including done under the gate', () => {
    expect(mergeActionHint('done', true)).toContain('moves the task to In review instead');
    expect(mergeActionHint('done', false)).toContain('moves to Done');
    expect(mergeActionHint('in_review', false)).toContain('does nothing');
    expect(mergeActionHint('none', false)).toContain('only recorded');
  });

  it('renders the select with the stored action, enabled with a GitHub token', () => {
    const html = renderStatic(<PrMergeSection project={project({ prMergeAction: 'done' })} />, {
      data: [[keys.githubStatus(), ok]],
    });
    expect(html).toContain('id="pull-requests"');
    expect(html).toContain('>Pull requests</h2>');
    expect(html).toContain('for="pr-merge-action"');
    expect(html).toContain('Move the task to Done');
    expect(html).not.toMatch(/<button[^>]*id="pr-merge-action"[^>]*disabled=""/);
    expect(html).not.toContain('role="status"');
  });

  it('is disabled with the reason while GitHub is not configured', () => {
    const html = renderStatic(<PrMergeSection project={project()} />, { data: [[keys.githubStatus(), none]] });
    expect(html).toMatch(
      /<button[^>]*id="pr-merge-action"[^>]*disabled=""|<button[^>]*disabled=""[^>]*id="pr-merge-action"/,
    );
    expect(html).toContain('role="status"');
  });
});
