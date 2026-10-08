import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Activity } from '@awm/shared';
import { keys } from '../../api/keys';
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
    createdAt: '2026-10-08T11:30:00.000Z',
  }) as Activity;

const render = (pages: Activity[][] | null, includeDeleted = false) => {
  const client = new QueryClient();
  if (pages) client.setQueryData(keys.taskActivity('t1', includeDeleted), { pages, pageParams: pages.map(() => undefined) });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ActivityCard taskId="t1" includeDeleted={includeDeleted} />
    </QueryClientProvider>,
  );
};

describe('ActivityCard paging', () => {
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
    expect(render(null)).toContain('Loading...');
  });

  it('uses the includeDeleted key for a trashed task', () => {
    expect(render([[entry(0)]], true)).toContain('<li ');
  });
});
