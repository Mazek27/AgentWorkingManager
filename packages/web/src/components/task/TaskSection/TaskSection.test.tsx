import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TaskSection } from './TaskSection';

describe('TaskSection', () => {
  it('labels the section with its h2', () => {
    const html = renderToStaticMarkup(
      <TaskSection headingId="x-heading" title="Files and commits">
        <p>body</p>
      </TaskSection>,
    );
    expect(html).toBe(
      '<section aria-labelledby="x-heading" class="flex flex-col gap-2"><h2 id="x-heading" class="text-base font-semibold">Files and commits</h2><p>body</p></section>',
    );
  });

  it('puts actions on the right of the heading row (header classes merge)', () => {
    const html = renderToStaticMarkup(
      <TaskSection
        headingId="n"
        title="Notes"
        actions={<button type="button">Edit</button>}
        headerClassName="flex-nowrap gap-4"
      >
        <p>body</p>
      </TaskSection>,
    );
    expect(html).toContain('<div class="flex items-center justify-between flex-nowrap gap-4"><h2 id="n"');
    expect(html).toContain('</h2><button type="button">Edit</button></div><p>body</p>');
  });

  it('keeps the heading row for empty actions', () => {
    const html = renderToStaticMarkup(
      <TaskSection headingId="s" title="Subtasks" actions={null}>
        <p />
      </TaskSection>,
    );
    expect(html).toContain('<div class="flex flex-wrap items-center justify-between gap-2"><h2 id="s"');
  });
});
