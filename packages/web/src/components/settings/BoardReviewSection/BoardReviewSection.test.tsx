import type { Project, ReviewSettings } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { BoardReviewSection } from './BoardReviewSection';

const project = { id: 'p1', name: 'demo' } as unknown as Project;

const settings = (over: Partial<ReviewSettings> = {}): ReviewSettings => ({
  projectId: 'p1',
  enabled: false,
  cron: '0 8 * * 1-5',
  timezone: 'UTC',
  staleDays: 3,
  questionDays: 2,
  minSteps: 2,
  duplicateThreshold: 0.8,
  unassignDays: 3,
  allowProposals: false,
  postMessage: true,
  lastRunAt: null,
  nextRunAt: null,
  lastResult: null,
  consecutiveFailures: 0,
  lastError: null,
  lastFailedAt: null,
  createdAt: null,
  updatedAt: null,
  ...over,
});

const render = (s: ReviewSettings) =>
  renderStatic(<BoardReviewSection project={project} />, { data: [[keys.reviewSettings('p1'), s]] });

describe('BoardReviewSection', () => {
  it('is the #board-review section; defaults have no Reset button', () => {
    const html = render(settings());
    expect(html).toContain('id="board-review"');
    expect(html).toContain('>Board review</h2>');
    expect(html).toContain('awm:board-review');
    expect(html).toContain('Run now');
    expect(html).not.toContain('Reset to defaults');
    expect(html).not.toContain('Last result');
  });

  it('shows the saved auto-unassign threshold', () => {
    const html = render(settings({ unassignDays: 14, createdAt: '2026-10-01T00:00:00.000Z' }));
    expect(html).toContain('Unassign after (days)');
    expect(html).toContain('value="14"');
  });

  it('shows Reset, the last result and the failure notice for a stored, auto-disabled review', () => {
    const html = render(
      settings({
        enabled: true,
        createdAt: '2026-10-01T00:00:00.000Z',
        consecutiveFailures: 5,
        lastError: 'boom',
        lastRunAt: '2026-10-12T08:00:00.000Z',
        lastResult: {
          project: { id: 'p1', name: 'demo' },
          generatedAt: '2026-10-12T08:00:00.000Z',
          settings: { staleDays: 3, questionDays: 2, minSteps: 2, duplicateThreshold: 0.8 },
          counts: {
            stale_in_progress: 1,
            thin_todo: 0,
            duplicate_title: 0,
            orphaned: 0,
            old_question: 0,
            overdue_milestone: 0,
            unassigned_in_progress: 0,
          },
          total: 1,
          findings: {
            total: 1,
            items: [{ kind: 'stale_in_progress', taskId: 't1', title: 'Old task', detail: 'No activity for 5 days' }],
          },
        },
      }),
    );
    expect(html).toContain('Reset to defaults');
    expect(html).toContain('turned off after 5 failed runs');
    expect(html).toContain('Last result');
    expect(html).toContain('Old task');
  });
});
