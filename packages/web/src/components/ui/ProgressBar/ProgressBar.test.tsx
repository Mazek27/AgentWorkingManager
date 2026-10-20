import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProgressBar } from './ProgressBar';

describe('ProgressBar', () => {
  it('stacks every subtask status (blocked included) and keeps the done / total label', () => {
    const html = renderToStaticMarkup(
      <ProgressBar counts={{ total: 6, todo: 2, in_progress: 1, blocked: 1, done: 2 }} />,
    );
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="2"');
    expect(html).toContain('aria-valuemax="6"');
    const order = [...html.matchAll(/data-status="(\w+)"/g)].map((m) => m[1]);
    expect(order).toEqual(['todo', 'in_progress', 'blocked', 'done']);
    expect(html).toContain('bg-amber"');
    expect(html).toContain('data-tip="2 to do, 1 in progress, 1 blocked, 2 done"');
    expect(html).toContain('>2 / 6</span>');
    expect(html).toContain('font-mono text-[11px]');
  });

  it('bare: a thin bar without the label, keeping the tooltip and aria', () => {
    const html = renderToStaticMarkup(<ProgressBar bare counts={{ total: 4, todo: 1, done: 3 }} />);
    expect(html).not.toContain('3 / 4');
    expect(html).toContain('h-1');
    expect(html).toContain('aria-valuenow="3"');
    expect(html).toContain('data-tip="1 to do, 3 done"');
  });

  it('thin: a 4px bar that keeps the done / total label', () => {
    const html = renderToStaticMarkup(<ProgressBar thin counts={{ total: 4, todo: 1, done: 3 }} />);
    expect(html).toContain('h-1 min-w-16');
    expect(html).toContain('>3 / 4</span>');
    expect(html).toContain('aria-valuenow="3"');
  });
});
