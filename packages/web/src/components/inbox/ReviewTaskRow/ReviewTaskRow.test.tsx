import type { OverviewTask } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ReviewTaskRow } from './ReviewTaskRow';

const NOW = Date.parse('2026-10-13T10:00:00.000Z');

const task = {
  id: 't1',
  key: 'AWM-12',
  title: 'Import labels',
  projectName: 'AWM',
  assignedAgent: { id: 'a1', name: 'worktree-ui' },
  subtaskCounts: { done: 2, total: 5 },
  updatedAt: '2026-10-13T09:56:00.000Z',
} as unknown as OverviewTask;

describe('ReviewTaskRow', () => {
  it('agent name, "in review" age, title, mono key and subtask progress', () => {
    const html = renderStatic(
      <ReviewTaskRow task={task} href="/inbox?tab=review&task=t1" selected={false} now={NOW} agentState="live" />,
    );
    expect(html.indexOf('aria-label="Live"')).toBeLessThan(html.indexOf('worktree-ui'));
    expect(html).toContain('in review');
    expect(html).toContain('Import labels');
    expect(html).toMatch(/font-mono[^>]*>AWM-12</);
    expect(html).toContain('2/5 subtasks done');
  });

  it('selected row is aria-current; no dot without a known agent state', () => {
    const html = renderStatic(<ReviewTaskRow task={task} href="/x" selected now={NOW} />);
    expect(html).toContain('aria-current="true"');
    expect(html).not.toContain('role="img"');
  });
});
