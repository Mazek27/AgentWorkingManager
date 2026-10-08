import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { SidebarProps } from '@/components/shell/Sidebar';
import { Sidebar } from './Sidebar';

const projects: SidebarProps['projects'] = [
  { id: 'p1', name: 'AgentWorkingManager', openQuestions: 2 },
  { id: 'p2', name: 'docs-site', openQuestions: 0 },
];

const render = (path: string, props: Partial<SidebarProps> = {}) =>
  renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <Sidebar projects={projects} inboxCount={0} liveCount={0} status="open" {...props} />
    </MemoryRouter>,
  );

/** The `<a>` whose href is `href` (and, when given, whose content includes `text`: `/` is also the brand link). */
const linkOf = (html: string, href: string, text?: string): string | undefined =>
  [...html.matchAll(/<a [^>]*>(?:(?!<\/a>).)*<\/a>/gs)]
    .map((m) => m[0])
    .find((a) => a.includes(`href="${href}"`) && (text === undefined || a.includes(text)));

describe('Sidebar', () => {
  it('hides the Inbox badge at 0 and shows the purple count otherwise', () => {
    const quiet = linkOf(render('/'), '/inbox')!;
    expect(quiet).toContain('Inbox');
    expect(quiet).not.toContain('bg-purple-chip');

    const busy = linkOf(render('/', { inboxCount: 3 }), '/inbox')!;
    expect(busy).toContain('bg-purple-chip text-purple-text');
    expect(busy).toContain('font-semibold');
    expect(busy).toContain('>3<');
  });

  it('puts a purple dot on projects with open questions only', () => {
    const html = render('/');
    const awm = linkOf(html, '/projects/p1')!;
    const docs = linkOf(html, '/projects/p2')!;
    expect(awm).toContain('bg-purple');
    expect(awm).toContain('2 open questions');
    expect(docs).not.toContain('bg-purple');
    expect(docs).toContain('docs-site');
  });

  it('marks the current project active, also on its task pages, and "All projects" only on /', () => {
    const onTask = render('/projects/p1/tasks/t9');
    expect(linkOf(onTask, '/projects/p1')).toContain('bg-accent-bg');
    expect(linkOf(onTask, '/projects/p1')).toContain('aria-current="page"');
    expect(linkOf(onTask, '/projects/p2')).not.toContain('bg-accent-bg');
    expect(linkOf(onTask, '/', 'All projects')).not.toContain('bg-accent-bg');

    const home = render('/');
    expect(linkOf(home, '/', 'All projects')).toContain('bg-accent-bg');
    expect(linkOf(home, '/projects/p1')).not.toContain('bg-accent-bg');

    const inbox = render('/inbox?question=q1');
    expect(linkOf(inbox, '/inbox')).toContain('bg-accent-bg');
    expect(linkOf(inbox, '/overview')).not.toContain('bg-accent-bg');
  });

  it('shows "N live" on Agents, "+ New project" and the live-updates footer per SSE status', () => {
    const html = render('/overview', { liveCount: 2 });
    expect(linkOf(html, '/agents')).toContain('2 live');
    expect(linkOf(html, '/?new=1')).toContain('+ New project');
    expect(html).toContain('Live updates');
    expect(html).toContain('bg-green');
    expect(render('/', { status: 'connecting' })).toContain('Connecting');
    expect(render('/', { status: 'connecting' })).toContain('animate-pulse');
    const offline = render('/', { status: 'closed' });
    expect(offline).toContain('Offline');
    expect(offline).toContain('bg-red');
  });

  it('renders the footer controls when given', () => {
    expect(render('/', { controls: <button type="button">theme</button> })).toContain('>theme</button>');
    expect(render('/')).not.toContain('theme');
  });
});
