import type { Project } from '@awm/shared';
import { DEFAULT_PROJECT_GATES } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { RepoForm } from './RepoForm';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  rootPaths: [],
  repoUrl: 'https://github.com/owner/derived',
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

describe('RepoForm', () => {
  it('prefills the repository derived from the repository URL; Cancel only with onDone, no Clear without githubRepo', () => {
    const bare = renderStatic(<RepoForm project={project} />);
    expect(bare).toContain('aria-label="GitHub repository"');
    expect(bare).toMatch(/<label[^>]*for="github-repo"[^>]*>GitHub repository<\/label>/);
    expect(bare).toContain('value="owner/derived"');
    expect(bare).toContain('font-mono');
    expect(bare).not.toContain('>Cancel</button>');
    expect(bare).not.toContain('>Clear</button>');
    expect(renderStatic(<RepoForm project={project} onDone={() => {}} />)).toContain('>Cancel</button>');
  });

  it('with an explicit githubRepo: Save disabled while unchanged, Clear only when allowed', () => {
    const linked = { ...project, githubRepo: 'owner/explicit' };
    const html = renderStatic(<RepoForm project={linked} allowClear onDone={() => {}} />);
    expect(html).toContain('value="owner/explicit"');
    expect(/<button[^>]*type="submit"[^>]*>Save<\/button>/.exec(html)?.[0]).toContain('disabled=""');
    expect(html).toContain('>Clear</button>');
    expect(html).toContain('data-tip="Forget the explicit repository (a github.com repository URL still counts)"');
    expect(renderStatic(<RepoForm project={linked} onDone={() => {}} />)).not.toContain('>Clear</button>');
  });
});
