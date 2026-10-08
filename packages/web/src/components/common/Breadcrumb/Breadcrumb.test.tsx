import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { Breadcrumb } from './Breadcrumb';

describe('Breadcrumb', () => {
  it('links all but the last item; tooltips via data-tip (title is a transitional alias)', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Breadcrumb
          items={[
            { label: 'AWM', to: '/projects/p1' },
            { label: 'Board', to: '/projects/p1', tip: 'Back to the board' },
            { label: 'tAbCdEf1', mono: true, title: 'tAbCdEf123456' },
          ]}
        />
      </MemoryRouter>,
    );
    expect(html).toContain('aria-label="Breadcrumb"');
    expect([...html.matchAll(/<a /g)]).toHaveLength(2);
    expect(html).toContain('data-tip="Back to the board"');
    expect(html).toMatch(/<span class="font-mono text-xs" aria-current="page"[^>]*data-tip="tAbCdEf123456"[^>]*>tAbCdEf1<\/span>/);
    expect(html).not.toContain('title=');
  });
});
