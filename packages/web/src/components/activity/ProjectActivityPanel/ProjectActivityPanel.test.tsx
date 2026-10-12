import { describe, expect, it } from 'vitest';
import type { Activity } from '@awm/shared';
import { keys } from '@/api/keys';
import { ACTIVITY_PAGE } from '@/lib/activity/activityFeed';
import { renderStatic } from '@/test/renderStatic';
import { ProjectActivityPanel } from './ProjectActivityPanel';

const entry = (i: number): Activity => ({
  id: `a${i}`,
  projectId: 'p1',
  taskId: null,
  subtaskId: null,
  agentId: null,
  agentName: 'main',
  userId: null,
  userName: null,
  type: 'agent.registered',
  payload: {},
  createdAt: new Date().toISOString(),
});

const render = (n: number) =>
  renderStatic(<ProjectActivityPanel projectId="p1" />, {
    // One loaded page of the paged feed (useProjectActivity).
    data: [[[...keys.activity('p1'), 'pages'], { pages: [Array.from({ length: n }, (_, i) => entry(i))], pageParams: [undefined] }]],
  });

describe('ProjectActivityPanel', () => {
  it('renders the Activity aside with the feed', () => {
    const html = render(2);
    expect(html).toContain('aria-labelledby="activity-heading"');
    expect(html).toContain('>Activity</h2>');
    expect(html).toContain('main');
    expect(html).not.toContain('Earlier activity');
  });

  it('offers "Earlier activity" once the feed fills its page', () => {
    expect(render(ACTIVITY_PAGE)).toContain('Earlier activity');
  });
});
