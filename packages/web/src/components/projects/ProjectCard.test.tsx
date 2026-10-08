import type { Agent } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ProjectWithCounts } from '../../api/queries';
import { NewProjectCard } from './NewProjectCard';
import { ProjectCard } from './ProjectCard';
import { PROJECTS_SHORTCUTS, ShortcutsFooter } from './ShortcutsFooter';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const MIN = 60_000;
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const project = (extra: Partial<ProjectWithCounts> = {}): ProjectWithCounts => ({
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: 'C:\\code\\AgentWorkingManager',
  repoUrl: null,
  githubRepo: null,
  description: 'Local task board for Claude Code agents.',
  definitionOfDone: [],
  createdAt: at(10 * 24 * 60 * MIN),
  updatedAt: at(3 * 24 * 60 * MIN),
  taskCounts: { total: 8, todo: 3, in_progress: 2, blocked: 1, done: 2 },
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
  }) as Agent;

const render = (ui: React.ReactElement) => renderToStaticMarkup(<MemoryRouter>{ui}</MemoryRouter>);
/** The card footer (agents line + active time); the status bar above it also carries green / amber segments. */
const footerOf = (html: string) => html.slice(html.lastIndexOf('border-t border-divider'));

describe('ProjectCard', () => {
  it('links to the project and shows title, path, description, counts, archived and the waiting chip', () => {
    const html = render(<ProjectCard project={project()} now={NOW} />);
    expect(html).toContain('href="/projects/p1"');
    expect(html).toContain('AgentWorkingManager');
    expect(html).toContain('C:\\code\\AgentWorkingManager');
    expect(html).toContain('Local task board for Claude Code agents.');
    expect(html).toContain('2 waiting');
    expect(html).toContain('bg-purple-chip');
    for (const text of ['3 todo', '2 in progress', '1 blocked', '2 done', '14 archived']) expect(html).toContain(text);
    // the stacked bar renders one segment per non-zero status
    for (const s of ['todo', 'in_progress', 'blocked', 'done']) expect(html).toContain(`data-status="${s}"`);
  });

  it('hides the waiting chip at 0 open questions and the archived count at 0', () => {
    const html = render(<ProjectCard project={project({ openQuestions: 0, archivedCount: 0 })} now={NOW} />);
    expect(html).not.toContain('waiting');
    expect(html).not.toContain('archived');
  });

  it('skips zero statuses in the counts row and says so without tasks', () => {
    const html = render(
      <ProjectCard project={project({ taskCounts: { total: 8, todo: 2, in_progress: 0, blocked: 0, done: 6 } })} now={NOW} />,
    );
    expect(html).toContain('2 todo');
    expect(html).toContain('6 done');
    expect(html).not.toContain('in progress');
    expect(html).not.toContain('blocked');
    const empty = render(
      <ProjectCard project={project({ taskCounts: { total: 0, todo: 0, in_progress: 0, blocked: 0, done: 0 } })} now={NOW} />,
    );
    expect(empty).toContain('No tasks yet');
  });

  it('footer: live agents with a green dot and "active just now" from the latest lastSeenAt', () => {
    const html = render(<ProjectCard project={project()} agents={[agent('main', 5_000), agent('worktree-ui', 8_000)]} now={NOW} />);
    expect(html).toContain('main, worktree-ui live');
    expect(footerOf(html)).toContain('rounded-full bg-green');
    expect(html).toContain('active just now');
  });

  it('footer: idle-only agents get the amber attention dot', () => {
    const html = render(<ProjectCard project={project()} agents={[agent('docs-writer', 22 * MIN)]} now={NOW} />);
    expect(html).toContain('docs-writer idle');
    expect(footerOf(html)).toContain('rounded-full bg-amber');
    expect(html).toContain('active 22m ago');
  });

  it('footer: without agents there is no dot and the time comes from updatedAt', () => {
    const html = render(<ProjectCard project={project()} now={NOW} />);
    expect(html).toContain('No agents connected');
    expect(footerOf(html)).not.toContain('rounded-full');
    expect(html).toContain('active 3d ago');
  });

  it('marks the selected card with aria-current and the accent ring', () => {
    const html = render(<ProjectCard project={project()} now={NOW} selected />);
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('ring-accent');
    expect(render(<ProjectCard project={project()} now={NOW} />)).not.toContain('aria-current');
  });

  it('is a min-w-0 flex column (no horizontal overflow at narrow widths)', () => {
    const html = render(<ProjectCard project={project()} now={NOW} />);
    const link = html.match(/<a [^>]*>/)?.[0] ?? '';
    expect(link).toContain('min-w-0');
    expect(link).toContain('flex-col');
  });
});

describe('NewProjectCard', () => {
  it('is a dashed button with the title and hint', () => {
    const html = renderToStaticMarkup(<NewProjectCard onClick={() => {}} />);
    expect(html).toContain('<button type="button"');
    expect(html).toContain('border-dashed');
    expect(html).toContain('New project');
    expect(html).toContain('let an agent register itself');
  });
});

describe('ShortcutsFooter', () => {
  it('renders a keycap per key with the label', () => {
    const html = renderToStaticMarkup(<ShortcutsFooter />);
    expect(PROJECTS_SHORTCUTS.map((s) => s.label)).toEqual(['select', 'open', 'new project']);
    const caps = [...html.matchAll(/<kbd[^>]*>([^<]*)<\/kbd>/g)].map((m) => m[1]);
    expect(caps).toEqual(['j', 'k', 'Enter', 'n']);
    expect(html).toContain('select');
    expect(html).toContain('new project');
  });
});
