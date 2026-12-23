import type { ReviewFinding, ReviewReport, ReviewSettings } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { ReviewCard } from './ReviewCard';

const finding = (i: number): ReviewFinding => ({
  kind: 'thin_todo',
  taskId: `t${i}`,
  title: `Task ${i}`,
  detail: 'No description',
});

const report = (total: number, items: ReviewFinding[]): ReviewReport => ({
  project: { id: 'p1', name: 'demo' },
  generatedAt: '2026-10-13T00:00:00.000Z',
  settings: { staleDays: 3, questionDays: 2, minSteps: 2, duplicateThreshold: 0.8 },
  counts: {
    stale_in_progress: 0,
    thin_todo: total,
    duplicate_title: 0,
    orphaned: 0,
    old_question: 0,
    overdue_milestone: 0,
    unassigned_in_progress: 0,
  },
  total,
  findings: { total, items },
});

const settings = (lastResult: ReviewReport | null): ReviewSettings => ({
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
  lastRunAt: lastResult ? '2026-10-13T00:00:00.000Z' : null,
  nextRunAt: null,
  lastResult,
  consecutiveFailures: 0,
  lastError: null,
  lastFailedAt: null,
  createdAt: lastResult ? '2026-10-13T00:00:00.000Z' : null,
  updatedAt: lastResult ? '2026-10-13T00:00:00.000Z' : null,
});

describe('ReviewCard', () => {
  it('shows the total and the top 5 findings with a link to the settings section', () => {
    const items = [1, 2, 3, 4, 5, 6, 7].map(finding);
    const html = renderStatic(<ReviewCard projectId="p1" projectName="demo" />, {
      data: [[keys.reviewSettings('p1'), settings(report(9, items))]],
    });
    expect(html).toContain('Board review · demo');
    expect(html).toContain('9 findings');
    expect(html).toContain('Task 5');
    expect(html).toContain('w-[118px] shrink-0 justify-center');
    expect(html).toContain('Thin descriptions');
    expect(html).not.toContain('Task 6');
    expect(html).toContain('... and 4 more');
    expect(html).toContain('href="/projects/p1/settings#board-review"');
  });

  it('renders the task key in a mono column only for findings that carry one', () => {
    const keyed: ReviewFinding = { ...finding(1), taskKey: 'AWM-271', title: 'Keyed task' };
    const milestone: ReviewFinding = {
      kind: 'overdue_milestone',
      taskId: null,
      milestoneId: 'm1',
      title: 'Milestone M1',
      detail: 'Overdue',
    };
    const html = renderStatic(<ReviewCard projectId="p1" projectName="demo" />, {
      data: [[keys.reviewSettings('p1'), settings(report(2, [keyed, milestone]))]],
    });
    expect(html).toContain('<span class="shrink-0 font-mono text-[11px] text-muted">AWM-271</span>');
    const list = html.slice(html.indexOf('<ul'));
    expect(list.split('font-mono').length - 1).toBe(1);
    expect(html).toContain('Milestone M1');
  });

  it('renders nothing without findings, without a stored run or before the settings arrive', () => {
    expect(
      renderStatic(<ReviewCard projectId="p1" projectName="demo" />, {
        data: [[keys.reviewSettings('p1'), settings(report(0, []))]],
      }),
    ).toBe('');
    expect(
      renderStatic(<ReviewCard projectId="p1" projectName="demo" />, {
        data: [[keys.reviewSettings('p1'), settings(null)]],
      }),
    ).toBe('');
    expect(renderStatic(<ReviewCard projectId="p1" projectName="demo" />)).toBe('');
  });
});
