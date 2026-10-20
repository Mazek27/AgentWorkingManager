import type { MilestoneWithCounts } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MilestoneForm } from './MilestoneForm';
import { milestoneProgressText } from './milestoneProgressText';

const milestone: MilestoneWithCounts = {
  id: 'm1',
  projectId: 'p1',
  name: 'v1.0',
  description: 'First release',
  dueDate: '2026-12-01',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
  taskCounts: { total: 8, todo: 4, in_progress: 2, in_review: 0, blocked: 1, done: 1 },
};

describe('milestone form', () => {
  it('summarises progress with only the non-zero parts', () => {
    expect(milestoneProgressText({ total: 0, todo: 0, in_progress: 0, in_review: 0, blocked: 0, done: 0 })).toBe(
      'no tasks',
    );
    expect(milestoneProgressText(milestone.taskCounts)).toBe('1 of 8 done · 2 in progress · 1 blocked');
    expect(milestoneProgressText({ total: 2, todo: 0, in_progress: 0, in_review: 0, blocked: 0, done: 2 })).toBe(
      '2 of 2 done',
    );
  });

  it('create form has no Delete, the edit form is prefilled and has Delete', () => {
    const create = renderStatic(<MilestoneForm projectId="p1" milestone={null} onDone={() => {}} />);
    expect(create).toContain('Create milestone');
    expect(create).not.toContain('>Delete<');
    const edit = renderStatic(<MilestoneForm projectId="p1" milestone={milestone} onDone={() => {}} />);
    expect(edit).toContain('value="v1.0"');
    expect(edit).toContain('value="First release"');
    expect(edit).toMatch(/<input[^>]*type="date"[^>]*value="2026-12-01"|<input[^>]*value="2026-12-01"[^>]*type="date"/);
    expect(edit).toContain('>Delete<');
  });
});
