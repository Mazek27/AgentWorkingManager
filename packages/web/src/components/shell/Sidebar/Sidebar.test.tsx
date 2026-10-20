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
  it('packs every top row to the left (Overview / Users have no spacer) with V02 row metrics', () => {
    const html = render('/');
    for (const href of ['/inbox', '/overview', '/agents', '/users']) {
      const a = linkOf(html, href)!;
      expect(a).toMatch(/class="[^"]*\bjustify-start\b/);
      expect(a).not.toMatch(/class="[^"]*\bjustify-between\b/);
      expect(a).toMatch(/class="[^"]*\bgap-2\.5\b[^"]*\bpy-1\.5\b|class="[^"]*\bpy-1\.5\b[^"]*\bgap-2\.5\b/);
    }
  });

  it('groups the account caption with the live-updates row at the bottom', () => {
    const html = render('/', { account: <p>ACCOUNT</p> });
    expect(html).toMatch(/<div class="mt-auto flex flex-col gap-2\.5"><p>ACCOUNT<\/p><div[^>]*>/);
  });

  it('hides the Inbox badge at 0 and shows the purple count otherwise', () => {
    const quiet = linkOf(render('/'), '/inbox')!;
    expect(quiet).toContain('Inbox');
    expect(quiet).not.toContain('rounded-full');

    const busy = linkOf(render('/', { inboxCount: 3 }), '/inbox')!;
    expect(busy).toContain('bg-purple text-white');
    expect(busy).toContain('h-[18px] min-w-[18px]');
    expect(busy).toContain('font-bold');
    expect(busy).toContain('>3<');
  });

  it('shows an amber idle-agent counter on Agents, hidden at 0', () => {
    expect(linkOf(render('/'), '/agents')).not.toContain('bg-amber-chip');
    const idle = linkOf(render('/', { liveCount: 1, idleCount: 2 }), '/agents')!;
    expect(idle).toContain('1 live');
    expect(idle).toContain('bg-amber-chip text-amber-text');
    expect(idle).toContain('data-tip="2 idle agents"');
    expect(idle).toContain('>2<');
  });

  it('names open questions and unread notifications in the Inbox badge tooltip', () => {
    const both = linkOf(render('/', { inboxCount: 5, unreadNotifications: 2 }), '/inbox')!;
    expect(both).toContain('data-tip="3 open questions, 2 unread notifications"');
    expect(both).toContain('>5<');
    const onlyQuestions = linkOf(render('/', { inboxCount: 3 }), '/inbox')!;
    expect(onlyQuestions).toContain('data-tip="3 open questions"');
  });

  it('puts a lock on restricted projects only', () => {
    const html = render('/', {
      projects: [
        { ...projects[0]!, visibility: 'restricted' },
        { ...projects[1]!, visibility: 'open' },
      ],
    });
    expect(linkOf(html, '/projects/p1')).toContain('aria-label="Restricted project"');
    expect(linkOf(html, '/projects/p2')).not.toContain('Restricted project');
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

  it('shows "N live" on Agents, the Projects header and the live-updates footer per live status', () => {
    const html = render('/overview', { liveCount: 2 });
    expect(linkOf(html, '/agents')).toContain('2 live');
    expect(html).not.toContain('+ New project');
    expect(html).toMatch(/Projects<\/span><span[^>]*>2<\/span>/);
    expect(html).toMatch(
      /<a[^>]*href="\/\?new=1"[^>]*aria-label="New project"[^>]*>|<a[^>]*aria-label="New project"[^>]*href="\/\?new=1"[^>]*>/,
    );
    expect(linkOf(html, '/?new=1')).toContain('size-[22px]');
    expect(linkOf(html, '/', 'All projects')).toContain('border-dashed');
    expect(html).toContain('Live updates');
    expect(html).toContain('bg-green');
    expect(render('/', { status: 'connecting' })).toContain('Connecting');
    expect(render('/', { status: 'connecting' })).toContain('animate-pulse');
    const offline = render('/', { status: 'closed' });
    expect(offline).toContain('Offline');
    expect(offline).toContain('bg-red');
  });

  it('links Users (active on /users) and shows the account line when given', () => {
    const html = render('/users', { account: <span>Signed in as Ola</span> });
    expect(linkOf(html, '/users', 'Users')).toContain('bg-accent-bg');
    expect(html).toContain('Signed in as Ola');
    expect(render('/')).not.toContain('Signed in as');
  });

  it('lists the saved views indented under the active project only, marking the active and default ones', () => {
    const views: SidebarProps['views'] = {
      projectId: 'p1',
      items: [
        {
          id: 'v1',
          name: 'Urgent',
          label: 'List · Urgent',
          href: '/projects/p1/list?priority=p0',
          isDefault: true,
          active: true,
        },
        {
          id: 'v2',
          name: 'Mine',
          label: 'Board · Mine',
          href: '/projects/p1?agent=a1',
          isDefault: false,
          active: false,
        },
      ],
    };
    const html = render('/projects/p1/list?priority=p0', { views });
    expect(html).toContain('aria-label="Saved views of AgentWorkingManager"');
    const urgent = linkOf(html, '/projects/p1/list?priority=p0')!;
    expect(urgent).toContain('List · Urgent');
    expect(urgent).toContain('ml-auto');
    expect(urgent).toContain('default');
    expect(urgent).toContain('aria-current="true"');
    expect(urgent).toContain('bg-accent-bg');
    const mine = linkOf(html, '/projects/p1?agent=a1')!;
    expect(mine).toContain('Board · Mine');
    expect(mine).not.toContain('aria-current');
    expect(mine).not.toContain('default');
    // a project that is not the views' project gets no sub-list; no views = no sub-list at all
    expect(render('/projects/p2', { views })).toContain('Saved views of AgentWorkingManager');
    expect(render('/projects/p2', { views })).not.toContain('Saved views of docs-site');
    expect(render('/projects/p1', { views: { projectId: 'p1', items: [] } })).not.toContain('Saved views of');
    expect(render('/projects/p1')).not.toContain('Saved views of');
  });

  it('gives the four global rows a leading icon', () => {
    const html = render('/');
    for (const href of ['/inbox', '/overview', '/agents', '/users'])
      expect(linkOf(html, href)).toContain('size-3.5 text-muted');
  });

  it('renders the footer controls when given', () => {
    expect(render('/', { controls: <button type="button">theme</button> })).toContain('>theme</button>');
    expect(render('/', { controls: <button type="button">theme</button> })).toContain('[&amp;_button]:size-6');
    expect(render('/')).not.toContain('theme');
  });

  it('renders project rows with tile, type glyph and counters, each hidden at 0', () => {
    const rich = render('/', {
      projects: [
        {
          id: 'p1',
          name: 'Alpha',
          key: 'AWM',
          openQuestions: 2,
          inProgress: 3,
          orphaned: 1,
          total: 9,
          githubRepo: 'o/r',
        },
      ],
    });
    const row = linkOf(rich, '/projects/p1')!;
    expect(row).toContain('>AW<');
    expect(row).toContain('aria-label="GitHub project"');
    expect(row).toContain('bg-purple-chip text-purple-text');
    expect(row).toContain('data-tip="2 open questions"');
    expect(row).toContain('data-tip="3 in progress"');
    expect(row).toContain('bg-amber-chip text-amber-text');
    expect(row).toContain('data-tip="1 orphaned task"');
    expect(row).not.toContain('empty');

    const quiet = linkOf(
      render('/', { projects: [{ id: 'p1', name: 'Alpha', key: 'AWM', openQuestions: 0, total: 4 }] }),
      '/projects/p1',
    )!;
    expect(quiet).toContain('aria-label="Local project"');
    expect(quiet).not.toContain('rounded-full');
  });

  it('mutes an empty project and shows the empty caption instead of counters', () => {
    const row = linkOf(
      render('/', { projects: [{ id: 'p1', name: 'Alpha', key: 'AWM', openQuestions: 2, total: 0 }] }),
      '/projects/p1',
    )!;
    expect(row).toContain('empty');
    expect(row).toContain('text-muted');
    expect(row).not.toContain('rounded-full');
  });
});
