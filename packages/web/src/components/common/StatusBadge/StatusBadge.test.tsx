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
    expect(todo).toContain('size-1.5 shrink-0 rounded-full bg-col-todo');
    expect(renderToStaticMarkup(<StatusBadge status="blocked" />)).toContain('rounded-full bg-amber');
    expect(renderToStaticMarkup(<StatusBadge status="done" />)).toContain('rounded-full bg-green');
    expect(todo).toContain('To do');
  });
});
