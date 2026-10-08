import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Dot } from './Dot';

describe('Dot', () => {
  it('renders the column square variant (decorative without a label)', () => {
    const html = renderToStaticMarkup(<Dot tone="todo" square />);
    expect(html).toContain('size-2.5');
    expect(html).toContain('rounded-[3px]');
    expect(html).toContain('bg-col-todo');
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('role=');
  });

  it('a label makes it a named image with a tooltip (title is a transitional alias)', () => {
    for (const html of [renderToStaticMarkup(<Dot tone="green" label="Done" />), renderToStaticMarkup(<Dot tone="green" title="Done" />)]) {
      expect(html).toContain('role="img"');
      expect(html).toContain('aria-label="Done"');
      expect(html).toContain('data-tip="Done"');
      expect(html).not.toContain('aria-hidden');
      expect(html).not.toContain('title=');
    }
  });
});
