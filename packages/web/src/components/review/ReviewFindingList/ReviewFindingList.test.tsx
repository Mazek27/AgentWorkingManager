import type { ReviewReport } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ReviewFindingList } from './ReviewFindingList';

const report: Pick<ReviewReport, 'counts' | 'findings'> = {
  counts: {
    stale_in_progress: 0,
    thin_todo: 3,
    duplicate_title: 1,
    orphaned: 0,
    old_question: 0,
    overdue_milestone: 1,
    unassigned_in_progress: 0,
  },
  findings: {
    total: 5,
    items: [
      { kind: 'thin_todo', taskId: 't1', title: 'Fix login', detail: 'No description' },
      {
        kind: 'duplicate_title',
        taskId: 't2',
        title: 'Add export',
        detail: 'Similar title',
        otherTaskId: 't3',
        otherTitle: 'Add exports',
        score: 0.91,
      },
      { kind: 'overdue_milestone', taskId: null, milestoneId: 'm1', title: 'v1.0', detail: '3 open tasks', ageDays: 4 },
    ],
  },
};

describe('ReviewFindingList', () => {
  it('groups by kind with counts, links tasks, shows both duplicate titles and the not-listed rest', () => {
    const html = renderStatic(<ReviewFindingList projectId="p1" report={report} />);
    expect(html).toContain('Thin descriptions');
    expect(html).toContain('Possible duplicates');
    expect(html).not.toContain('Orphaned');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('Add export');
    expect(html).toContain('Add exports');
    expect(html).toContain('href="/projects/p1/tasks/t3"');
    expect(html).toContain('... and 2 more');
    expect(html).toContain('>v1.0</span>');
    expect(html).toContain('4d');
  });

  it('says so without findings', () => {
    const none = { counts: {} as ReviewReport['counts'], findings: { total: 0, items: [] } };
    expect(renderStatic(<ReviewFindingList projectId="p1" report={none} />)).toContain('No findings.');
  });
});
