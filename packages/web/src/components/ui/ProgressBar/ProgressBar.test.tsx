import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProgressBar } from './ProgressBar';

describe('ProgressBar', () => {
  it('stacks every subtask status (blocked included) and keeps the done / total label', () => {
    const html = renderToStaticMarkup(<ProgressBar counts={{ total: 6, todo: 2, in_progress: 1, blocked: 1, done: 2 }} />);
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
});
