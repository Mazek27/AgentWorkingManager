import type { Agent, PathReservation } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { ReservedPathsSection } from './ReservedPathsSection';

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const res = (over: Partial<PathReservation>): PathReservation => ({
  id: 'r1',
  taskId: 't1',
  taskKey: 'AWM-1',
  projectId: 'p1',
  agentId: null,
  pattern: 'packages/web/**',
  createdAt: new Date(NOW - 5 * 60_000).toISOString(),
  ...over,
});

const render = (rows: PathReservation[], agents: Partial<Agent>[] = []) =>
  renderStatic(<ReservedPathsSection taskId="t1" now={NOW} />, {
    data: [
      [keys.taskPaths('t1'), rows],
      [keys.agents(), agents],
    ],
  });

describe('ReservedPathsSection', () => {
  it('renders nothing without reservations', () => {
    expect(render([])).toBe('');
  });

  it('lists patterns in monospace with agent name and age', () => {
    const html = render([res({ agentId: 'a1' }), res({ id: 'r2', pattern: 'src/a.ts' })], [{ id: 'a1', name: 'bot' }]);
    expect(html).toContain('Reserved paths');
    expect(html).toContain('2 paths');
    expect(html).toContain('<code');
    expect(html).toContain('packages/web/**');
    expect(html).toContain('src/a.ts');
    expect(html).toContain('bot');
    expect(html).toContain('5m');
  });
});
