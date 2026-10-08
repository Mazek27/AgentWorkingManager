import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StatusBadge } from './StatusBadge';


describe('StatusBadge', () => {
  it('StatusBadge is a semantic chip in the status tone', () => {
    expect(renderToStaticMarkup(<StatusBadge status="in_progress" />)).toContain('bg-accent-chip text-accent-text');
    expect(renderToStaticMarkup(<StatusBadge status="blocked" />)).toContain('bg-amber-chip');
    expect(renderToStaticMarkup(<StatusBadge status="done" />)).toContain('bg-green-chip');
    const todo = renderToStaticMarkup(<StatusBadge status="todo" />);
    expect(todo).toContain('bg-chip');
    expect(todo).toContain('font-semibold');
    expect(todo).toContain('To do');
  });
});
