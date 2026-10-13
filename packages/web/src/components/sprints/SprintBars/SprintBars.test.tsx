import type { SprintStats } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SprintBars } from './SprintBars';

const stats = (over: Partial<SprintStats> = {}): SprintStats => ({
  total: 31,
  done: 18,
  open: 13,
  estimatedMinutes: 2460,
  doneMinutes: 1320,
  unestimated: 0,
  ...over,
});

describe('SprintBars', () => {
  it('renders two labelled bars with captions', () => {
    const html = renderStatic(<SprintBars stats={stats()} inProgress={5} />);
    expect(html).toContain('Tasks: 18 of 31 done · 5 in progress · 8 to do');
    expect(html).toContain('Hours: 22h of 41h estimated work done · 19h left');
    expect((html.match(/role="img"/g) ?? []).length).toBe(2);
    expect(html).toContain('aria-label="Tasks: 18 of 31 done');
    expect(html).toContain('data-status="in_progress"');
  });

  it('fills from the left (done, then in progress) over the track, without a to-do segment', () => {
    const html = renderStatic(<SprintBars stats={stats()} inProgress={5} />);
    expect(html.indexOf('data-status="done"')).toBeLessThan(html.indexOf('data-status="in_progress"'));
    expect(html).not.toContain('data-status="todo"');
    expect(html).toContain('bg-chip');
    expect(html).toContain('width:58.1%');
  });

  it('shows no hours bar without estimates', () => {
    const html = renderStatic(<SprintBars stats={stats({ estimatedMinutes: 0, doneMinutes: 0 })} inProgress={0} />);
    expect(html).toContain('Hours: no estimates yet');
    expect((html.match(/role="img"/g) ?? []).length).toBe(1);
  });
});
