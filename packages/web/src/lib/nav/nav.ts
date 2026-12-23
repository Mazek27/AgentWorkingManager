/**
 * App-shell navigation helpers (pure): the project tab bar, which tab / project a pathname points at, the
 * legacy `/webhooks` redirect, the sidebar counts (Inbox badge, "N live") and the sidebar project rows.
 */
import { type Agent, type Project, type ProjectWithCounts, projectRoots } from '@awm/shared';
import { agentState } from '@/lib/agents/agents';
import { isWindowsClient, rootFor } from '@/lib/links/editor';

export type ProjectTab =
  | 'board'
  | 'list'
  | 'graph'
  | 'milestones'
  | 'sprints'
  | 'timeline'
  | 'metrics'
  | 'notes'
  | 'tips'
  | 'settings';

/** The project tab bar, in display order; `segment` is the path segment after `/projects/:id` ('' = index). */
export const PROJECT_TABS: ReadonlyArray<{ id: ProjectTab; label: string; segment: string }> = [
  { id: 'board', label: 'Board', segment: '' },
  { id: 'list', label: 'List', segment: 'list' },
  { id: 'graph', label: 'Graph', segment: 'graph' },
  { id: 'milestones', label: 'Milestones', segment: 'milestones' },
  { id: 'sprints', label: 'Sprints', segment: 'sprints' },
  { id: 'timeline', label: 'Timeline', segment: 'timeline' },
  { id: 'metrics', label: 'Metrics', segment: 'metrics' },
  { id: 'notes', label: 'Notes', segment: 'notes' },
  { id: 'tips', label: 'Features tips', segment: 'tips' },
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

/** The global sidebar items; `/` matches exactly, the others by prefix (`/inbox?question=x` stays active). */
export function isNavActive(
  pathname: string,
  to: '/' | '/inbox' | '/overview' | '/tips' | '/agents' | '/users' | '/devices',
): boolean {
  if (to === '/') return pathname === '/';
  return pathname === to || pathname.startsWith(`${to}/`);
}

/**
 * `GET /api/projects` items as sidebar project rows (`SidebarProject`): open questions, in-progress and orphaned
 * counters (`orphanedCount`, 0 from an older server that does not send it) and the task total.
 */
export function sidebarProjects(projects: ReadonlyArray<ProjectWithCounts>) {
  return projects.map((p) => ({
    id: p.id,
    name: p.name,
    openQuestions: p.openQuestions,
    visibility: p.visibility,
    key: p.key ?? undefined,
    inProgress: p.taskCounts.in_progress,
    orphaned: p.orphanedCount ?? 0,
    total: p.taskCounts.total,
    repoUrl: p.repoUrl,
    githubRepo: p.githubRepo,
  }));
}

/** Inbox badge: open questions + owner-action tasks across projects (`waitingCount`; hidden at 0 by the sidebar). */
export function inboxCount(
  projects: ReadonlyArray<Pick<ProjectWithCounts, 'id' | 'openQuestions' | 'waitingCount'>>,
): number {
  return projects.reduce((sum, p) => sum + Math.max(0, p.waitingCount ?? p.openQuestions), 0);
}

/** "N live" in the sidebar: agents seen within the live window and not marked stale. */
export function liveCount(
  agents: ReadonlyArray<Pick<Agent, 'lastSeenAt' | 'staleAt'>>,
  now: number = Date.now(),
): number {
  return agents.filter((a) => agentState(a, now) === 'live').length;
}

/** The amber Agents counter in the sidebar: agents that are idle (seen, but not live and not stale). */
export function idleCount(
  agents: ReadonlyArray<Pick<Agent, 'lastSeenAt' | 'staleAt'>>,
  now: number = Date.now(),
): number {
  return agents.filter((a) => agentState(a, now) === 'idle').length;
}

/** `github.com/owner/repo` from a repository URL (scheme stripped, trailing `/` and `.git` dropped). */
export function repoDisplay(repoUrl: string): string {
  return repoUrl
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^www\./, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

type SublineProject = Pick<Project, 'rootPath' | 'repoUrl' | 'githubRepo'> & Partial<Pick<Project, 'rootPaths'>>;

const repoOf = (project: SublineProject): string =>
  project.repoUrl ? repoDisplay(project.repoUrl) : project.githubRepo ? `github.com/${project.githubRepo}` : '';

/**
 * The mono line under the project title: `root · github.com/owner/repo` (repo from `repoUrl`, else from
 * `githubRepo`); each part is optional, an empty string when neither is set. With several roots (CONTRACT "Root
 * paths") it shows the root of this browser's OS plus `+N`, like the project card.
 */
export function projectSubline(project: SublineProject, windows: boolean = isWindowsClient()): string {
  const roots = projectRoots(project);
  const root = rootFor('', roots, windows);
  const shown = root ? `${root}${roots.length > 1 ? ` +${roots.length - 1}` : ''}` : '';
  return [shown, repoOf(project)].filter(Boolean).join(' · ');
}

/** Tooltip of the subline: every root, one per line, then the repo. */
export function projectSublineTip(project: SublineProject): string {
  return [...projectRoots(project), repoOf(project)].filter(Boolean).join('\n');
}
