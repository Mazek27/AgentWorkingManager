import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { StateFilter } from './StateFilter';

describe('StateFilter', () => {
  it('shows the count only on All', () => {
    const html = renderStatic(
      <StateFilter value="all" counts={{ all: 6, live: 2, idle: 3, stale: 1, paused: 0 }} onChange={() => {}} />,
    );
    expect(html).toContain('All · 6');
    expect(html).not.toMatch(/(Live|Idle|Stale|Paused) · \d/);
    for (const label of ['>Live<', '>Idle<', '>Stale<', '>Paused<']) expect(html).toContain(label);
  });
});
