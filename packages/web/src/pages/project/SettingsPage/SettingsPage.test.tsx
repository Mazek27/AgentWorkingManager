import type { Project } from '@awm/shared';
import { DEFAULT_PROJECT_GATES } from '@awm/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { activeSettingsSection, SETTINGS_SECTIONS } from '@/components/settings/SettingsNav';
import type { ProjectOutletContext } from '@/components/shell/ProjectLayout';
import { SettingsPage } from './SettingsPage';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  key: 'AWM',
  rootPath: 'C:\\code\\AgentWorkingManager',
  rootPaths: [],
  repoUrl: 'https://github.com/owner/AgentWorkingManager',
  githubRepo: null,
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
  definitionOfDone: [
    { id: 'd1', text: 'pnpm test passes' },
    { id: 'd2', text: 'docs/CONTRACT.md updated together with any API change' },
  ],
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

const ctx: ProjectOutletContext = { project, agents: [], tab: 'settings' };

/** The page inside a ProjectLayout-like outlet; queries stay pending in a static render (no fetch). */
const render = (url: string) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route element={<Outlet context={ctx} />}>
            <Route path="/projects/:projectId/settings" element={<SettingsPage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('SettingsPage', () => {
  it('renders every section with its anchor id and the nav links to them', () => {
    const html = render('/projects/p1/settings');
    for (const s of SETTINGS_SECTIONS) {
      expect(html).toContain(`id="${s.id}"`);
      expect(html).toContain(`href="/projects/p1/settings#${s.id}"`);
    }
    expect(html).toContain('aria-label="Settings sections"');
    // Section headings per the mock
    for (const title of [
      'General',
      'Access',
      'Editor',
      'Definition of Done',
      'Task templates',
      'Recurring tasks',
      'Webhooks',
      'GitHub',
      'Pull requests',
      'Data',
    ]) {
      expect(html).toContain(`>${title}</h2>`);
    }
  });

  it('renders the project key form after General', () => {
    const html = render('/projects/p1/settings');
    expect(html).toContain('id="project-key"');
    expect(html).toContain('value="AWM"');
  });

  it('no longer has a Milestones section or nav entry (it is a project tab now)', () => {
    expect((SETTINGS_SECTIONS as ReadonlyArray<{ id: string }>).map((s) => s.id)).not.toContain('milestones');
    const html = render('/projects/p1/settings');
    expect(html).not.toContain('id="milestones"');
    expect(html).not.toContain('settings#milestones');
    expect(html).not.toContain('>Milestones</h2>');
  });

  it('marks the nav item of the hash as current (General without a hash); the webhooks redirect target exists', () => {
    expect(activeSettingsSection('')).toBe('general');
    expect(activeSettingsSection('#webhooks')).toBe('webhooks');
    expect(activeSettingsSection('#nope')).toBe('general');
    expect(activeSettingsSection('#export')).toBe('data');
    expect(activeSettingsSection('#import-remote')).toBe('data');
    const plain = render('/projects/p1/settings');
    expect(/<a[^>]*aria-current="true"[^>]*href="\/projects\/p1\/settings#general"/.test(plain)).toBe(true);
    const hooks = render('/projects/p1/settings#webhooks');
    expect(/<a[^>]*aria-current="true"[^>]*href="\/projects\/p1\/settings#webhooks"/.test(hooks)).toBe(true);
    expect(hooks).toContain('<section id="webhooks"');
    expect(hooks).not.toContain('disabled</span>');
  });

  it('shows the Definition of Done list, the GitHub link derived from the repo URL and the List tab links', () => {
    const html = render('/projects/p1/settings');
    expect(html).toContain('<span class="min-w-0 break-words">pnpm test passes</span>');
    expect(html).toContain('>Edit list</button>');
    expect(html).toContain('href="https://github.com/owner/AgentWorkingManager"');
    expect(html).toContain('(from the repository URL)');
    expect(html).toContain('href="/projects/p1/list?archived=1"');
    expect(html).toContain('href="/projects/p1/list?trash=1"');
    expect(html).toContain('0 archived tasks · 0 tasks in the trash');
  });
});
