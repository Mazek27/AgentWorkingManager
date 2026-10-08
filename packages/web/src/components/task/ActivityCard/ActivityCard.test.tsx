import type { Activity } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ActivityCard } from './ActivityCard';

describe('ActivityCard', () => {
  it('renders the activity timeline inside a card under the Activity heading', () => {
    const activity = [
      {
        id: 'a1',
        projectId: 'p1',
        taskId: 't1',
        subtaskId: null,
        agentId: 'ag1',
        agentName: 'worktree-ui',
        type: 'task.claimed',
        payload: {},
        createdAt: new Date().toISOString(),
      },
    ] as Activity[];
    const html = renderStatic(<ActivityCard activity={activity} />);
    expect(html).toContain('<section aria-labelledby="task-activity-heading"');
    expect(html).toContain('>Activity</h2>');
    expect(html).toMatch(/<div class="[^"]*rounded-card p-4"><ol class="flex flex-col gap-3.5">/);
    expect(html).toContain('<strong class="font-semibold">worktree-ui</strong> claimed the task');
    // Task-level feed: entries do not link to their task.
    expect(html).not.toContain('href=');
  });

  it('says so when there is no activity', () => {
    expect(renderStatic(<ActivityCard activity={[]} />)).toContain('No activity yet.');
  });
});
