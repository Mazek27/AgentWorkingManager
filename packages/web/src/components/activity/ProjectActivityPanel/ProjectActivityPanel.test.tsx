import type { Activity } from '@awm/shared';
import { describe, expect, it } from 'vitest';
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
    data: [
      [
        [...keys.activity('p1'), 'pages'],
        { pages: [Array.from({ length: n }, (_, i) => entry(i))], pageParams: [undefined] },
      ],
    ],
  });

describe('ProjectActivityPanel', () => {
  it('renders the Activity aside with the feed', () => {
    const html = render(2);
    expect(html).toContain('aria-labelledby="activity-heading"');
    // The heading is the CardHeader inside the card (after the card's opening tag), with the divider row.
    expect(html).toContain('<h2 id="activity-heading" class="text-[13px] font-bold">Activity</h2>');
    expect(html.indexOf('border-line')).toBeLessThan(html.indexOf('>Activity</h2>'));
    expect(html).toContain('border-b border-divider px-4 py-3');
    expect(html).toContain('main');
    expect(html).not.toContain('Earlier activity');
    // The 12px / 17px rows with the 6px dot are applied from the panel's wrapper.
    expect(html).toContain('leading-[17px]');
    expect(html).toContain('size-1.5');
  });

  it('offers "Earlier activity" once the feed fills its page', () => {
    expect(render(ACTIVITY_PAGE)).toContain('Earlier activity');
  });
});
