import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PageHeader, pageTitleClass } from './PageHeader';

describe('PageHeader', () => {
  it('title + subtitle only: a column header (Overview)', () => {
    const html = renderToStaticMarkup(
      <PageHeader title="Overview" subtitle="Agents and open work across all projects." />,
    );
    expect(html).toBe(
      `<header class="flex flex-col gap-0.5"><h1 class="${pageTitleClass}">Overview</h1><p class="text-muted">Agents and open work across all projects.</p></header>`,
    );
  });

  it('with actions: title block left, actions right (Projects); align end (Agents)', () => {
    const html = renderToStaticMarkup(
      <PageHeader title="Projects" subtitle="3 projects" actions={<button type="button">New project</button>} />,
    );
    expect(html).toContain('<header class="flex flex-wrap justify-between gap-4 items-center">');
    expect(html).toContain('<div class="flex min-w-0 flex-col gap-0.5"><h1');
    expect(html).toContain('<button type="button">New project</button></header>');
    expect(renderToStaticMarkup(<PageHeader title="Agents" actions={<span />} align="end" />)).toContain('items-end');
    expect(renderToStaticMarkup(<PageHeader title="Agents" />)).not.toContain('<p');
  });
});
