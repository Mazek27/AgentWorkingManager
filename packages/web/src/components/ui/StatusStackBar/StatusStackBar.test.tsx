import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StatusStackBar, stackWidths } from './StatusStackBar';

describe('StatusStackBar', () => {
  it('segment widths sum to 100% and follow the todo / in progress / blocked / done order', () => {
    const w = stackWidths({ todo: 1, in_progress: 1, blocked: 1, done: 0 });
    expect(w.todo + w.in_progress + w.blocked + w.done).toBeCloseTo(100, 6);
    expect(w.done).toBe(0);
    const html = renderToStaticMarkup(
      <StatusStackBar values={{ todo: 3, in_progress: 2, blocked: 1, done: 2 }} palette="projects" />,
    );
    const widths = [...html.matchAll(/width:([\d.]+)%/g)].map((m) => Number(m[1]));
    expect(widths).toHaveLength(4);
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 6);
    const order = [...html.matchAll(/data-status="(\w+)"/g)].map((m) => m[1]);
    expect(order).toEqual(['todo', 'in_progress', 'blocked', 'done']);
  });

  it('uses the palette colours and skips empty segments', () => {
    const projects = renderToStaticMarkup(
      <StatusStackBar values={{ todo: 1, in_progress: 0, blocked: 1, done: 1 }} palette="projects" />,
    );
    expect(projects).toContain('bg-col-todo');
    expect(projects).toContain('bg-amber"');
    expect(projects).not.toContain('data-status="in_progress"');
    const metrics = renderToStaticMarkup(
      <StatusStackBar values={{ todo: 1, in_progress: 1, blocked: 1, done: 1 }} palette="metrics" size="lg" />,
    );
    expect(metrics).toContain('bg-dot-idle');
    expect(metrics).toContain('bg-amber-bar');
    expect(metrics).toContain('h-3.5');
  });

  it('size xs is a 6px bar, the default stays 8px', () => {
    const v = { todo: 1, done: 1 };
    expect(renderToStaticMarkup(<StatusStackBar values={v} palette="projects" size="xs" />)).toContain('h-1.5');
    expect(renderToStaticMarkup(<StatusStackBar values={v} palette="projects" />)).toMatch(/\bh-2\b/);
  });

  it('renders an empty track when everything is zero', () => {
    const html = renderToStaticMarkup(
      <StatusStackBar values={{ todo: 0, in_progress: 0, blocked: 0, done: 0 }} palette="projects" />,
    );
    expect(html).toContain('bg-line');
    expect(html).not.toContain('data-status');
    expect(stackWidths({ todo: 0, in_progress: 0, blocked: 0, done: 0 })).toEqual({
      todo: 0,
      in_progress: 0,
      blocked: 0,
      done: 0,
    });
  });

  it('a label names the bar (role="img") and becomes its tooltip', () => {
    const text = 'To do 1h · Done 2h';
    for (const html of [
      renderToStaticMarkup(
        <StatusStackBar values={{ todo: 1, in_progress: 0, blocked: 0, done: 0 }} palette="metrics" label={text} />,
      ),
    ]) {
      expect(html).toContain('role="img"');
      expect(html).toContain(`aria-label="${text}"`);
      expect(html).toContain(`data-tip="${text}"`);
      expect(html).not.toContain('title=');
    }
    expect(
      renderToStaticMarkup(
        <StatusStackBar values={{ todo: 1, in_progress: 0, blocked: 0, done: 0 }} palette="projects" />,
      ),
    ).not.toContain('role=');
  });
});
