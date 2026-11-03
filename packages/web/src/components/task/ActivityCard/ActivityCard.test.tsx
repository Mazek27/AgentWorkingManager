import type { Activity } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { ActivityCard } from './ActivityCard';

const entry = (i: number): Activity =>
  ({
    id: `ac${i}`,
    projectId: 'p1',
    taskId: 't1',
    subtaskId: null,
    agentId: 'ag1',
    agentName: 'worktree-ui',
    type: 'task.claimed',
    payload: {},
    createdAt: new Date().toISOString(),
  }) as Activity;

/** The card with `pages` of the task's paged activity in the cache (`null` = nothing loaded yet). */
const render = (pages: Activity[][] | null, includeDeleted = false) =>
  renderStatic(<ActivityCard taskId="t1" includeDeleted={includeDeleted} />, {
    data: pages ? [[keys.taskActivity('t1', includeDeleted), { pages, pageParams: pages.map(() => undefined) }]] : [],
  });

describe('ActivityCard', () => {
  it('renders the activity timeline inside a card under the Activity heading', () => {
    const html = render([[entry(0)]]);
    expect(html).toMatch(
      /<section class="[^"]*rounded-card[^"]*px-4 py-3" aria-labelledby="task-activity-heading"><h2 id="task-activity-heading" class="mb-1 text-sm font-semibold">Activity<\/h2><ol class="flex flex-col">/,
    );
    expect(html).toContain('line-clamp-2');
    expect(html).toContain('<strong class="font-medium">worktree-ui</strong> claimed the task');
    // Task-level feed: entries do not link to their task.
    expect(html).not.toContain('href=');
  });

  it('offers "Earlier activity" while the last loaded page is full', () => {
    const html = render([[0, 1, 2, 3, 4].map(entry)]);
    expect(html).toContain('>Earlier activity<');
    expect(html.match(/<li /g)).toHaveLength(5);
  });

  it('shows every loaded page and hides the button at the end', () => {
    const html = render([[0, 1, 2, 3, 4].map(entry), [5, 6].map(entry)]);
    expect(html.match(/<li /g)).toHaveLength(7);
    expect(html).not.toContain('Earlier activity');
  });

  it('shows the empty state and the loading state', () => {
    expect(render([[]])).toContain('No activity yet.');
    expect(render(null)).toContain('aria-label="Loading"');
  });

  it('uses the includeDeleted key for a trashed task', () => {
    expect(render([[entry(0)]], true)).toContain('<li ');
  });
});
