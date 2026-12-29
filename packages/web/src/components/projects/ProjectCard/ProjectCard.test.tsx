import type { Agent } from '@awm/shared';
import { DEFAULT_PROJECT_GATES } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ProjectWithCounts } from '@/api/queries';
import { ProjectCard } from './ProjectCard';

const NOW = Date.parse('2026-10-08T12:00:00Z');

const MIN = 60_000;

const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const project = (extra: Partial<ProjectWithCounts> = {}): ProjectWithCounts => ({
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: 'C:\\code\\AgentWorkingManager',
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: 'Local task board for Claude Code agents.',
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
  createdAt: at(10 * 24 * 60 * MIN),
  updatedAt: at(3 * 24 * 60 * MIN),
  taskCounts: { total: 8, todo: 3, in_progress: 2, in_review: 0, blocked: 1, done: 2 },
  archivedCount: 14,
  openQuestions: 2,
  ...extra,
});

const agent = (name: string, seenAgo: number): Agent =>
  ({
    id: `id-${name}`,
    name,
    projectId: 'p1',
    sessionLabel: null,
    registeredAt: at(2 * 60 * MIN),
    lastSeenAt: at(seenAgo),
    staleAt: null,
    removedAt: null,
    pausedAt: null,
    pauseReason: null,
    pausedBy: null,
    stopRequestedAt: null,
    stopReason: null,
    parentAgentId: null,
  }) as Agent;

const render = (ui: React.ReactElement) => renderToStaticMarkup(<MemoryRouter>{ui}</MemoryRouter>);

/** The card footer (agents line + active time); the status bar above it also carries green / amber segments. */
const footerOf = (html: string) => html.slice(html.lastIndexOf('border-t border-divider'));

describe('ProjectCard', () => {
  it('shows a right-aligned red "N orphaned" alert chip only above 0', () => {
    const html = render(<ProjectCard project={project()} now={NOW} orphaned={3} />);
    expect(html).toContain('3 orphaned');
    expect(html).toContain('ml-auto');
    expect(render(<ProjectCard project={project()} now={NOW} />)).not.toContain('orphaned');
  });

  it('links to the project and shows title, path, description, counts, archived and the waiting chip', () => {
    const html = render(<ProjectCard project={project()} now={NOW} />);
    expect(html).toContain('href="/projects/p1"');
    expect(html).toContain('AgentWorkingManager');
    expect(html).toContain('C:\\code\\AgentWorkingManager');
    expect(html).toContain('Local task board for Claude Code agents.');
    expect(html).toContain('2 waiting');
    expect(html).toContain('bg-purple-chip');
    expect(html).toContain('3 to do, 2 in progress, 1 blocked, 2 done');
    expect(html).toContain('14 archived');
    // the stacked bar renders one segment per non-zero status
    for (const s of ['todo', 'in_progress', 'blocked', 'done']) expect(html).toContain(`data-status="${s}"`);
  });

  it('shows the project tile and the type chip', () => {
    const html = render(<ProjectCard project={{ ...project(), key: 'AWM', githubRepo: 'Mazek27/awm' }} now={NOW} />);
    expect(html).toContain('size-7');
    expect(html).toContain('>AW</span>');
    expect(html).toContain('>github</span>');
    expect(html).not.toContain('bg-chip text-muted');
    const empty = render(
      <ProjectCard
        project={{
          ...project(),
          key: 'AWM',
          taskCounts: { total: 0, todo: 0, in_progress: 0, in_review: 0, blocked: 0, done: 0 },
        }}
        now={NOW}
      />,
    );
    expect(empty).toContain('bg-chip text-muted');
    expect(empty).toContain('>local<');
  });

  it('shows one root path and how many other checkouts there are', () => {
    const html = render(
      <ProjectCard project={project({ rootPath: '/home/me/awm', rootPaths: ['D:\\awm'] })} now={NOW} />,
    );
    expect(html).toContain('/home/me/awm +1');
  });

  it('hides the waiting chip at 0 open questions and the archived count at 0', () => {
    const html = render(<ProjectCard project={project({ openQuestions: 0, archivedCount: 0 })} now={NOW} />);
    expect(html).not.toContain('waiting');
    expect(html).not.toContain('archived');
  });

  it('shows the visibility Meta chip (restricted / open) and the open-task Data ring', () => {
    const restricted = render(<ProjectCard project={project({ visibility: 'restricted' })} now={NOW} />);
    expect(restricted).toContain('>restricted<');
    expect(restricted).not.toContain('>open<');
    const open = render(<ProjectCard project={project()} now={NOW} />);
    expect(open).toContain('>open<');
    // 8 tasks, 2 done
    expect(open).toContain('6 open');
    expect(open).toContain('font-mono');
    const none = render(
      <ProjectCard
        project={project({ taskCounts: { total: 2, todo: 0, in_progress: 0, in_review: 0, blocked: 0, done: 2 } })}
        now={NOW}
      />,
    );
    expect(none).not.toContain('0 open');
  });

  it('skips zero statuses in the counts row and says so without tasks', () => {
    const html = render(
      <ProjectCard
        project={project({ taskCounts: { total: 8, todo: 2, in_progress: 0, in_review: 0, blocked: 0, done: 6 } })}
        now={NOW}
      />,
    );
    expect(html).toContain('2 to do');
    expect(html).toContain('6 done');
    expect(html).not.toContain('in progress');
    expect(html).not.toContain('blocked');
    const empty = render(
      <ProjectCard
        project={project({ taskCounts: { total: 0, todo: 0, in_progress: 0, in_review: 0, blocked: 0, done: 0 } })}
        now={NOW}
      />,
    );
    expect(empty).toContain('No tasks yet');
  });

  it('footer: live agents with a green dot and "active just now" from the latest lastSeenAt', () => {
    const html = render(
      <ProjectCard project={project()} agents={[agent('main', 5_000), agent('worktree-ui', 8_000)]} now={NOW} />,
    );
    expect(html).toContain('2 agents live');
    expect(html).toContain('main, worktree-ui');
    expect(footerOf(html)).toContain('text-green-text');
    expect(footerOf(html)).toContain('rounded-full bg-green');
    expect(html).toContain('active just now');
  });

  it('footer: idle-only agents get the amber attention dot', () => {
    const html = render(<ProjectCard project={project()} agents={[agent('docs-writer', 22 * MIN)]} now={NOW} />);
    expect(html).toContain('1 agent idle');
    expect(footerOf(html)).toContain('text-amber-text');
    expect(footerOf(html)).toContain('rounded-full bg-amber');
    expect(html).toContain('active 22m ago');
  });

  it('footer: without agents there is no dot and the time comes from updatedAt', () => {
    const html = render(<ProjectCard project={project()} now={NOW} />);
    expect(html).toContain('No agents connected');
    expect(footerOf(html)).not.toContain('rounded-full');
    expect(html).toContain('active 3d ago');
  });

  it('is a min-w-0 flex column (no horizontal overflow at narrow widths)', () => {
    const html = render(<ProjectCard project={project()} now={NOW} />);
    const link = html.match(/<a [^>]*>/)?.[0] ?? '';
    expect(link).toContain('min-w-0');
    expect(link).toContain('flex-col');
  });

  it('shows the active member count and hides it when the server omits it', () => {
    const withCount = renderToStaticMarkup(
      <MemoryRouter>
        <ProjectCard project={project({ memberCount: 3 })} now={NOW} />
      </MemoryRouter>,
    );
    expect(withCount).toContain('3 members');
    const one = renderToStaticMarkup(
      <MemoryRouter>
        <ProjectCard project={project({ memberCount: 1 })} now={NOW} />
      </MemoryRouter>,
    );
    expect(one).toContain('1 member<');
    const without = renderToStaticMarkup(
      <MemoryRouter>
        <ProjectCard project={project({})} now={NOW} />
      </MemoryRouter>,
    );
    expect(without).not.toMatch(/member/);
  });

  it('has a star button outside the link only when favorites can be toggled', () => {
    expect(render(<ProjectCard project={project()} now={NOW} />)).not.toContain('aria-pressed');
    const off = render(<ProjectCard project={project()} now={NOW} onToggleFavorite={() => {}} />);
    expect(off).toContain('aria-label="Favorite AgentWorkingManager"');
    expect(off).toContain('aria-pressed="false"');
    expect(off.indexOf('</a>')).toBeLessThan(off.indexOf('<button'));
    const on = render(<ProjectCard project={project()} now={NOW} favorite onToggleFavorite={() => {}} />);
    expect(on).toContain('aria-pressed="true"');
    expect(on).toContain('data-tip="Remove from favorites"');
  });
});
