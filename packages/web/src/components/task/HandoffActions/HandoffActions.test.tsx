import type { TaskSummary } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { HandoffActions } from './HandoffActions';

const summary = {
  changed: 'Did it.',
  files: ['a.ts'],
  remaining: '',
  createdAt: '2026-11-03T10:00:00.000Z',
} as TaskSummary;
const base = { id: 't1', projectId: 'p1', summary, handoffFeedback: null, assignedAgent: null } as const;

describe('HandoffActions', () => {
  it('renders nothing without a handoff', () => {
    expect(renderStatic(<HandoffActions task={{ ...base, status: 'done', summary: null }} />)).toBe('');
  });

  it('offers copy, link and rating, but no send back outside review', () => {
    const html = renderStatic(<HandoffActions task={{ ...base, status: 'done' }} />);
    expect(html).toContain('aria-label="Copy as Markdown"');
    expect(html).toContain('aria-label="Not helpful"');
    expect(html).not.toContain('Send back to agent');
  });

  it('adds the send-back shortcut while the task is in review', () => {
    const html = renderStatic(<HandoffActions task={{ ...base, status: 'in_review' }} />);
    expect(html).toContain('Send back to agent');
  });
});
