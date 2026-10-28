import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ProjectTabs } from './ProjectTabs';

/** The `<a>` whose href is `href` (and, when given, whose content includes `text`: `/` is also the brand link). */
const linkOf = (html: string, href: string, text?: string): string | undefined =>
  [...html.matchAll(/<a [^>]*>(?:(?!<\/a>).)*<\/a>/gs)]
    .map((m) => m[0])
    .find((a) => a.includes(`href="${href}"`) && (text === undefined || a.includes(text)));

describe('ProjectTabs', () => {
  const render = (active: Parameters<typeof ProjectTabs>[0]['active']) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <ProjectTabs projectId="p1" active={active} />
      </MemoryRouter>,
    );

  it('is a tablist of ten links; only the active tab is aria-selected', () => {
    const html = render('list');
    expect(html).toContain('role="tablist"');
    const tabs = [...html.matchAll(/<a [^>]*role="tab"[^>]*>/g)].map((m) => m[0]);
    expect(tabs).toHaveLength(10);
    expect(tabs.filter((t) => t.includes('aria-selected="true"'))).toHaveLength(1);
    expect(linkOf(html, '/projects/p1/list')).toContain('aria-selected="true"');
    expect(linkOf(html, '/projects/p1/list')).toContain('font-semibold');
    expect(linkOf(html, '/projects/p1')).toContain('aria-selected="false"');
  });

  it('has an inline slot on the bordered tab row and the below slot on its own line', () => {
    const html = render('timeline');
    const row = html.match(/<div class="flex items-end gap-x-4 border-b border-line max-md:flex-wrap">/);
    expect(row).not.toBeNull();
    const rowHtml = html.slice(row!.index!, html.indexOf('justify-end gap-2 pt-2.5'));
    // The tablist and the inline slot are both inside the bordered row; the tablist keeps -mb-px, no border of its own.
    expect(rowHtml).toMatch(/role="tablist"[^>]*class="[^"]*-mb-px[^"]*min-w-0 flex-1/);
    expect(rowHtml).not.toMatch(/role="tablist"[^>]*class="[^"]*border-b/);
    expect(rowHtml).toContain('ml-auto flex shrink-0 items-center gap-2 pb-1 empty:hidden');
    // Below md the inline slot takes its own line above the tabs.
    expect(rowHtml).toContain('max-md:order-first max-md:basis-full');
    // The below slot stays after the row, on its own line.
    expect(html).toContain('justify-end gap-2 pt-2.5 empty:hidden');
    expect(html.indexOf('justify-end gap-2 pt-2.5')).toBeGreaterThan(html.indexOf('ml-auto flex shrink-0'));
  });

  it('puts Graph after List and Milestones before Timeline, and selects Milestones on its route', () => {
    const html = render('milestones');
    const labels = [...html.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(labels).toEqual([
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
    expect(linkOf(html, '/projects/p1/milestones')).toContain('aria-selected="true"');
    expect(linkOf(html, '/projects/p1/milestones')).toContain('aria-current="page"');
    expect(linkOf(html, '/projects/p1/list')).toContain('aria-selected="false"');
    expect(linkOf(html, '/projects/p1/timeline')).toContain('aria-selected="false"');
  });

  it('shows a red Board counter (orphaned tasks) and an amber Milestones counter (at risk), hidden at 0', () => {
    const quiet = render('board');
    expect(quiet).not.toContain('h-[18px]');
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ProjectTabs projectId="p1" active="board" orphanedCount={3} atRiskMilestones={1} />
      </MemoryRouter>,
    );
    expect(linkOf(html, '/projects/p1', 'Board')).toContain('bg-red-bg text-red-text');
    expect(linkOf(html, '/projects/p1', 'Board')).toContain('>3<');
    expect(linkOf(html, '/projects/p1/milestones')).toContain('bg-amber-chip text-amber-text');
    expect(linkOf(html, '/projects/p1/list')).not.toContain('h-[18px]');
  });

  it('selects the Graph tab on its route', () => {
    const html = render('graph');
    expect(linkOf(html, '/projects/p1/graph')).toContain('aria-selected="true"');
    expect(linkOf(html, '/projects/p1/graph')).toContain('>Graph<');
    expect(linkOf(html, '/projects/p1/list')).toContain('aria-selected="false"');
  });

  it('has no selected tab on pages without one (task page)', () => {
    const html = render(null);
    expect(html).not.toContain('aria-selected="true"');
  });
});
