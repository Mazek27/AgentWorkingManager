import type { ProjectWithCounts } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  activeProjectTab,
  inboxCount,
  isNavActive,
  legacySettingsRedirect,
  liveCount,
  PROJECT_TABS,
  projectIdFromPath,
  projectSubline,
  projectSublineTip,
  projectTabHref,
  repoDisplay,
  sidebarProjects,
  webhooksRedirect,
} from './nav';

describe('project tabs', () => {
  it('lists Board · List · Graph · Milestones · Sprints · Timeline · Metrics · Notes · Features tips · Settings and builds their hrefs', () => {
    expect(PROJECT_TABS.map((t) => t.label)).toEqual([
      'Board',
      'List',
      'Graph',
      'Milestones',
      'Sprints',
      'Timeline',
      'Metrics',
      'Notes',
      'Features tips',
      'Settings',
    ]);
    expect(projectTabHref('p1', 'board')).toBe('/projects/p1');
    expect(projectTabHref('p1', 'list')).toBe('/projects/p1/list');
    expect(projectTabHref('p1', 'graph')).toBe('/projects/p1/graph');
    expect(projectTabHref('p1', 'milestones')).toBe('/projects/p1/milestones');
    expect(projectTabHref('p1', 'settings')).toBe('/projects/p1/settings');
    expect(projectTabHref('a b', 'notes')).toBe('/projects/a%20b/notes');
  });

  it('resolves the active tab from the pathname', () => {
    expect(activeProjectTab('/projects/p1')).toBe('board');
    expect(activeProjectTab('/projects/p1/')).toBe('board');
    expect(activeProjectTab('/projects/p1/list')).toBe('list');
    expect(activeProjectTab('/projects/p1/graph')).toBe('graph');
    expect(activeProjectTab('/projects/p1/milestones')).toBe('milestones');
    expect(activeProjectTab('/projects/p1/sprints')).toBe('sprints');
    expect(activeProjectTab('/projects/p1/timeline')).toBe('timeline');
    expect(activeProjectTab('/projects/p1/metrics')).toBe('metrics');
    expect(activeProjectTab('/projects/p1/notes')).toBe('notes');
    expect(activeProjectTab('/projects/p1/settings')).toBe('settings');
  });

  it('has no tab on task pages, the legacy webhooks path, unknown segments and global pages', () => {
    expect(activeProjectTab('/projects/x/tasks/y')).toBeNull();
    expect(activeProjectTab('/projects/x/webhooks')).toBeNull();
    expect(activeProjectTab('/projects/x/nope')).toBeNull();
    expect(activeProjectTab('/projects/x/list/extra')).toBeNull();
    expect(activeProjectTab('/projects/x/milestones/extra')).toBeNull();
    expect(activeProjectTab('/')).toBeNull();
    expect(activeProjectTab('/overview')).toBeNull();
    expect(activeProjectTab('/projects')).toBeNull();
  });

  it('knows which project a path is about, task pages included', () => {
    expect(projectIdFromPath('/projects/x/tasks/y')).toBe('x');
    expect(projectIdFromPath('/projects/x')).toBe('x');
    expect(projectIdFromPath('/projects/a%20b/list')).toBe('a b');
    expect(projectIdFromPath('/inbox')).toBeNull();
    expect(projectIdFromPath('/')).toBeNull();
  });

  it('redirects the retired webhooks page to the Settings tab anchor', () => {
    expect(webhooksRedirect('x')).toBe('/projects/x/settings#webhooks');
  });
});

describe('graph tab', () => {
  it('sits between List and Milestones; deeper graph paths have no tab', () => {
    const ids = PROJECT_TABS.map((t) => t.id);
    expect(ids.indexOf('graph')).toBe(ids.indexOf('list') + 1);
    expect(ids.indexOf('milestones')).toBe(ids.indexOf('graph') + 1);
    expect(activeProjectTab('/projects/x/graph/extra')).toBeNull();
  });
});

describe('milestones tab', () => {
  it('sits between Graph and Sprints', () => {
    const ids = PROJECT_TABS.map((t) => t.id);
    expect(ids.indexOf('milestones')).toBe(ids.indexOf('graph') + 1);
    expect(ids.indexOf('sprints')).toBe(ids.indexOf('milestones') + 1);
    expect(ids.indexOf('timeline')).toBe(ids.indexOf('sprints') + 1);
  });

  it('redirects the old Settings #milestones anchor to the tab, and no other settings hash', () => {
    expect(legacySettingsRedirect('x', '#milestones')).toBe('/projects/x/milestones');
    expect(legacySettingsRedirect('a b', '#milestones')).toBe('/projects/a%20b/milestones');
    expect(legacySettingsRedirect('x', '#webhooks')).toBeNull();
    expect(legacySettingsRedirect('x', '')).toBeNull();
  });
});

describe('global nav', () => {
  it('matches / exactly and the other items by prefix', () => {
    expect(isNavActive('/', '/')).toBe(true);
    expect(isNavActive('/projects/x', '/')).toBe(false);
    expect(isNavActive('/inbox', '/inbox')).toBe(true);
    expect(isNavActive('/inbox/', '/inbox')).toBe(true);
    expect(isNavActive('/inboxes', '/inbox')).toBe(false);
    expect(isNavActive('/overview', '/agents')).toBe(false);
  });
});

describe('sidebar counts', () => {
  it('inbox badge sums the open questions of every project', () => {
    expect(inboxCount([])).toBe(0);
    expect(inboxCount([{ id: 'a', openQuestions: 0 }])).toBe(0);
    expect(
      inboxCount([
        { id: 'a', openQuestions: 2 },
        { id: 'b', openQuestions: 0 },
        { id: 'c', openQuestions: 1 },
      ]),
    ).toBe(3);
  });

  it('sidebar rows carry open questions, in progress, orphaned (0 without orphanedCount) and the total', () => {
    const base = {
      id: 'p1',
      name: 'Alpha',
      key: 'AWM',
      visibility: 'public',
      repoUrl: null,
      githubRepo: 'o/r',
      openQuestions: 2,
      taskCounts: { total: 9, todo: 1, in_progress: 3, in_review: 0, done: 5, blocked: 0 },
    } as unknown as ProjectWithCounts;
    expect(sidebarProjects([{ ...base, orphanedCount: 4 }])).toEqual([
      {
        id: 'p1',
        name: 'Alpha',
        key: 'AWM',
        visibility: 'public',
        repoUrl: null,
        githubRepo: 'o/r',
        openQuestions: 2,
        inProgress: 3,
        orphaned: 4,
        total: 9,
      },
    ]);
    expect(sidebarProjects([base])[0]?.orphaned).toBe(0);
  });

  it('live count follows agentState: recent and not stale', () => {
    const now = Date.parse('2026-10-08T12:00:00.000Z');
    const seen = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString();
    expect(
      liveCount(
        [
          { lastSeenAt: seen(10), staleAt: null },
          { lastSeenAt: seen(20), staleAt: null },
          { lastSeenAt: seen(60 * 60), staleAt: null },
          { lastSeenAt: seen(5), staleAt: seen(1) },
        ],
        now,
      ),
    ).toBe(2);
    expect(liveCount([], now)).toBe(0);
  });
});

describe('project subline', () => {
  it('shows rootPath · repo host/path, falling back to the GitHub repo', () => {
    expect(repoDisplay('https://github.com/owner/AWM.git')).toBe('github.com/owner/AWM');
    expect(repoDisplay('https://www.github.com/owner/AWM/')).toBe('github.com/owner/AWM');
    expect(projectSubline({ rootPath: 'C:\\code\\AWM', repoUrl: 'https://github.com/o/r', githubRepo: null })).toBe(
      'C:\\code\\AWM · github.com/o/r',
    );
    expect(projectSubline({ rootPath: null, repoUrl: null, githubRepo: 'o/r' })).toBe('github.com/o/r');
    expect(projectSubline({ rootPath: '/srv/app', repoUrl: null, githubRepo: null })).toBe('/srv/app');
    expect(projectSubline({ rootPath: null, repoUrl: null, githubRepo: null })).toBe('');
  });

  it('shows the root of the browser OS with +N and lists every root in the tooltip', () => {
    const p = {
      rootPath: '/home/me/repo',
      rootPaths: ['C:\\Users\\me\\repo', '/srv/other'],
      repoUrl: 'https://github.com/o/r',
      githubRepo: null,
    };
    expect(projectSubline(p, false)).toBe('/home/me/repo +2 · github.com/o/r');
    expect(projectSubline(p, true)).toBe('C:\\Users\\me\\repo +2 · github.com/o/r');
    expect(projectSublineTip(p)).toBe('/home/me/repo\nC:\\Users\\me\\repo\n/srv/other\ngithub.com/o/r');
    expect(projectSublineTip({ rootPath: null, repoUrl: null, githubRepo: null })).toBe('');
  });
});
