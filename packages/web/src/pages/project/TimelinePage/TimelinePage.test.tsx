import type { Timeline } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { TimelinePage } from './TimelinePage';

const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

const base: Timeline = {
  projectId: 'p1',
  from: iso(now - 6 * 3_600_000),
  to: iso(now),
  now: iso(now),
  gapMs: 20 * 60_000,
  truncated: false,
  lanes: [],
};

const withLane: Timeline = {
  ...base,
  lanes: [
    {
      agentId: 'a1',
      name: 'main',
      live: true,
      lastSeenAt: iso(now),
      staleAt: null,
      eventCount: 4,
      sessions: [{ start: iso(now - 60 * 60_000), end: iso(now), open: true, eventCount: 4, taskIds: ['t1'] }],
      markers: [],
    },
  ],
};

const tasks = [{ id: 't1', key: 'AWM-12', title: 'Timeline chart' }];

const render = (timeline: Timeline) =>
  renderStatic(<TimelinePage />, {
    path: '/projects/:projectId/timeline',
    route: '/projects/p1/timeline',
    data: [
      [keys.timelineFor('p1', 'today'), timeline],
      [[...keys.tasks('p1'), { includeArchived: true, view: 'graph' }], tasks],
    ],
  });

describe('TimelinePage', () => {
  it('renders caption, legend, a lane with its state, a task bar, the session card and the Time travel card', () => {
    const html = render(withLane);
    expect(html).toContain('What each agent worked on, session by session.');
    expect(html).toContain('Idle gap');
    expect(html).toContain('main');
    expect(html).toContain('AWM-12');
    expect(html).toContain('Selected session');
    expect(html).toContain('Time travel');
    expect(html).toContain('Restore this board');
    expect(html).toContain('aria-label="Moment"');
  });

  it('shows the empty state and still the Time travel card without lanes', () => {
    const html = render(base);
    expect(html).toContain('No agent activity in this range');
    expect(html).not.toContain('Selected session');
    expect(html).toContain('Time travel');
  });
});
