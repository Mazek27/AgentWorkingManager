/**
 * App-shell navigation helpers (pure): the project tab bar, which tab / project a pathname points at, the
 * legacy `/webhooks` redirect, and the sidebar counts (Inbox badge, "N live").
 */
import type { Agent, Project } from '@awm/shared';
import { agentState } from './format';

export type ProjectTab = 'board' | 'list' | 'milestones' | 'timeline' | 'metrics' | 'notes' | 'settings';

/** The project tab bar, in display order; `segment` is the path segment after `/projects/:id` ('' = index). */
export const PROJECT_TABS: ReadonlyArray<{ id: ProjectTab; label: string; segment: string }> = [
  { id: 'board', label: 'Board', segment: '' },
  { id: 'list', label: 'List', segment: 'list' },
  { id: 'milestones', label: 'Milestones', segment: 'milestones' },
  { id: 'timeline', label: 'Timeline', segment: 'timeline' },
  { id: 'metrics', label: 'Metrics', segment: 'metrics' },
  { id: 'notes', label: 'Notes', segment: 'notes' },
  { id: 'settings', label: 'Settings', segment: 'settings' },
];

const TAB_BY_SEGMENT = new Map<string, ProjectTab>(PROJECT_TABS.map((t) => [t.segment, t.id]));

/** `/projects/:id` for the board, `/projects/:id/<segment>` for the other tabs. */
export function projectTabHref(projectId: string, tab: ProjectTab): string {
  const segment = PROJECT_TABS.find((t) => t.id === tab)?.segment ?? '';
  const base = `/projects/${encodeURIComponent(projectId)}`;
  return segment ? `${base}/${segment}` : base;
}

/** Where the retired Webhooks page now lives: the Settings tab, scrolled to its Webhooks section. */
export function webhooksRedirect(projectId: string): string {
  return `${projectTabHref(projectId, 'settings')}#webhooks`;
}

/**
 * Milestones used to be a Settings section: `/projects/:id/settings#milestones` now lives at the Milestones tab.
 * Null for any other settings hash.
 */
export function legacySettingsRedirect(projectId: string, hash: string): string | null {
  return hash === '#milestones' ? projectTabHref(projectId, 'milestones') : null;
}

/** `['projects', id, ...rest]` of a `/projects/:id/...` pathname, or null for any other path. */
function projectSegments(pathname: string): { projectId: string; rest: string[] } | null {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] !== 'projects' || !parts[1]) return null;
  let projectId = parts[1];
  try {
    projectId = decodeURIComponent(projectId);
  } catch {
    // keep the raw segment
  }
  return { projectId, rest: parts.slice(2) };
}

/** The project a pathname is about (any `/projects/:id...` route, task pages included), else null. */
export function projectIdFromPath(pathname: string): string | null {
  return projectSegments(pathname)?.projectId ?? null;
}

/**
 * The active project tab of a pathname: `/projects/x` = board, `/projects/x/list` = list, ... Task pages
 * (`/projects/x/tasks/y`), the legacy `/projects/x/webhooks` and any unknown segment have no tab (null).
 */
export function activeProjectTab(pathname: string): ProjectTab | null {
  const seg = projectSegments(pathname);
  if (!seg) return null;
  if (seg.rest.length > 1) return null;
  return TAB_BY_SEGMENT.get(seg.rest[0] ?? '') ?? null;
}

/** Legacy path → its replacement, or null when the pathname is current (`/projects/x/webhooks` → settings). */
export function legacyRedirect(pathname: string): string | null {
  const seg = projectSegments(pathname);
  if (!seg || seg.rest.length !== 1 || seg.rest[0] !== 'webhooks') return null;
  return webhooksRedirect(seg.projectId);
}

/** The global sidebar items; `/` matches exactly, the others by prefix (`/inbox?question=x` stays active). */
export function isNavActive(pathname: string, to: '/' | '/inbox' | '/overview' | '/agents'): boolean {
  if (to === '/') return pathname === '/';
  return pathname === to || pathname.startsWith(`${to}/`);
}

/** Inbox badge: open questions across projects (hidden at 0 by the sidebar). */
export function inboxCount(projects: ReadonlyArray<Pick<Project, 'id'> & { openQuestions: number }>): number {
  return projects.reduce((sum, p) => sum + Math.max(0, p.openQuestions), 0);
}

/** "N live" in the sidebar: agents seen within the live window and not marked stale. */
export function liveCount(agents: ReadonlyArray<Pick<Agent, 'lastSeenAt' | 'staleAt'>>, now: number = Date.now()): number {
  return agents.filter((a) => agentState(a, now) === 'live').length;
}

/** `github.com/owner/repo` from a repository URL (scheme stripped, trailing `/` and `.git` dropped). */
export function repoDisplay(repoUrl: string): string {
  return repoUrl
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^www\./, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

/**
 * The mono line under the project title: `rootPath · github.com/owner/repo` (repo from `repoUrl`, else from
 * `githubRepo`); each part is optional, an empty string when neither is set.
 */
export function projectSubline(project: Pick<Project, 'rootPath' | 'repoUrl' | 'githubRepo'>): string {
  const repo = project.repoUrl ? repoDisplay(project.repoUrl) : project.githubRepo ? `github.com/${project.githubRepo}` : '';
  return [project.rootPath, repo].filter((s): s is string => !!s).join(' · ');
}
