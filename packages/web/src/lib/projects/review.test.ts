import { describe, expect, it } from 'vitest';
import { defaultReviewForm, groupReviewFindings, reviewFormErrors, toSetReviewInput } from './review';

describe('review helpers', () => {
  it('validates the threshold bounds', () => {
    const ok = defaultReviewForm('UTC');
    expect(reviewFormErrors(ok)).toEqual({});
    const bad = {
      ...ok,
      staleDays: '0',
      questionDays: '91',
      minSteps: '11',
      duplicateThreshold: '0.4',
      unassignDays: '0',
    };
    expect(Object.keys(reviewFormErrors(bad)).sort()).toEqual([
      'duplicateThreshold',
      'minSteps',
      'questionDays',
      'staleDays',
      'unassignDays',
    ]);
    expect(reviewFormErrors({ ...ok, minSteps: '0', duplicateThreshold: '1' })).toEqual({});
  });

  it('maps the form to the REST input', () => {
    expect(toSetReviewInput({ ...defaultReviewForm(' UTC '), cron: ' 0 8 * * * ' })).toMatchObject({
      enabled: false,
      cron: '0 8 * * *',
      timezone: 'UTC',
      staleDays: 3,
      duplicateThreshold: 0.8,
      unassignDays: 3,
      postMessage: true,
    });
  });

  it('groups in kind order and counts what the report cut', () => {
    const groups = groupReviewFindings({
      counts: {
        stale_in_progress: 0,
        thin_todo: 25,
        duplicate_title: 0,
        orphaned: 1,
        old_question: 0,
        overdue_milestone: 0,
        unassigned_in_progress: 0,
      },
      findings: {
        total: 26,
        items: [
          { kind: 'orphaned', taskId: 'a', title: 'A', detail: '' },
          { kind: 'thin_todo', taskId: 'b', title: 'B', detail: '' },
        ],
      },
    });
    expect(groups.map((g) => [g.kind, g.count, g.more])).toEqual([
      ['thin_todo', 25, 24],
      ['orphaned', 1, 0],
    ]);
  });
});
