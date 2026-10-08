import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Dot } from './Dot';


describe('Dot', () => {
  it('renders the column square variant', () => {
    const html = renderToStaticMarkup(<Dot tone="todo" square />);
    expect(html).toContain('size-2.5');
    expect(html).toContain('rounded-[3px]');
    expect(html).toContain('bg-col-todo');
    expect(html).toContain('aria-hidden="true"');
  });
});
