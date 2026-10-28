import { DEFAULT_PROJECT_GATES, type GithubStatus, type Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { GithubSection } from './GithubSection';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  rootPaths: [],
  repoUrl: null,
  githubRepo: 'owner/repo',
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
  definitionOfDone: [],
  visibility: 'open',
  wipLimit: 0,
  reviewRequired: false,
  requireCriteria: false,
  prKeyMatch: true,
  gates: DEFAULT_PROJECT_GATES,
  prMergeAction: 'none',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};
const ok: GithubStatus = { enabled: true, configured: true, tokenSource: 'env', reason: null };
const render = (p: Project, status: GithubStatus = ok) =>
  renderStatic(<GithubSection project={p} />, { data: [[keys.githubStatus(), status]] });
const syncButton = (html: string) => /<button[^>]*>(?:Sync PRs|Syncing\.\.\.)<\/button>/.exec(html)?.[0] ?? '';

describe('GithubSection PR key matching', () => {
  it('shows the "Link PRs by task key" checkbox bound to prKeyMatch', () => {
    const on = render(project);
    expect(on).toMatch(/<label[^>]*for="pr-key-match"[^>]*>/);
    expect(/<button[^>]*id="pr-key-match"[^>]*>/.exec(on)?.[0]).toContain('aria-checked="true"');
    expect(on).toContain('Link PRs by task key');
    const off = render({ ...project, prKeyMatch: false });
    expect(/<button[^>]*id="pr-key-match"[^>]*>/.exec(off)?.[0]).toContain('aria-checked="false"');
  });

  it('Sync PRs is enabled, full width on mobile, when GitHub is configured and the repo is set (even with the toggle off)', () => {
    for (const p of [project, { ...project, prKeyMatch: false }]) {
      const btn = syncButton(render(p));
      expect(btn).not.toBe('');
      expect(btn).not.toContain('disabled=""');
      expect(btn).toContain('w-full');
    }
  });

  it('Sync PRs is disabled with the reason without a repo or without a token', () => {
    const noRepo = render({ ...project, githubRepo: null });
    expect(syncButton(noRepo)).toContain('disabled=""');
    expect(noRepo).toContain('data-tip="Set the repository first."');
    const noToken = render(project, { enabled: true, configured: false, tokenSource: null, reason: null });
    expect(syncButton(noToken)).toContain('disabled=""');
    const off = render(project, { enabled: false, configured: false, tokenSource: null, reason: 'GitHub is off' });
    expect(syncButton(off)).toContain('disabled=""');
    expect(off).toContain('data-tip="GitHub is off"');
  });
});
