import type { SearchHit, TaskIndexEntry } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { applyPrefill, recommend, shouldRecommend, signalOf, wordCount } from './recommend';

const hit = (id: string, cosine: number | null, extra: Partial<SearchHit> = {}): SearchHit => ({
  kind: 'task',
  id,
  projectId: 'p1',
  projectName: 'P',
  taskId: id,
  taskTitle: id,
  taskStatus: 'todo',
  archived: false,
  title: `\u0002T\u0003itle ${id}`,
  snippet: '',
  fromName: null,
  ...(cosine === null ? {} : { cosine }),
  ...extra,
});
const entry = (id: string, extra: Partial<TaskIndexEntry> = {}): TaskIndexEntry => ({
  id,
  key: `AWM-${id}`,
  title: `Title ${id}`,
  status: 'todo',
  archivedAt: null,
  priority: 'p2',
  assignedAgentId: null,
  parentId: null,
  milestoneId: 'm1',
  labelIds: ['l1'],
  ...extra,
});

describe('signalOf', () => {
  it('maps cosine to 0..3 bars at the documented thresholds', () => {
    expect([0.3, 0.45, 0.55, 0.65, 0.9].map(signalOf)).toEqual([0, 1, 2, 3, 3]);
    expect(signalOf(null)).toBe(1);
  });
});

describe('words', () => {
  it('needs three words', () => {
    expect(wordCount('  a  b ')).toBe(2);
    expect(shouldRecommend('fix the bug')).toBe(true);
    expect(shouldRecommend('fix bug')).toBe(false);
  });
});

describe('recommend', () => {
  it('picks the best open task and keeps the rest as alternatives', () => {
    const r = recommend([hit('a', 0.7), hit('b', 0.5), hit('c', 0.2)], 'p1', [entry('a'), entry('b'), entry('c')]);
    expect(r?.top).toMatchObject({ taskId: 'a', key: 'AWM-a', signal: 3, label: 'Title a', milestoneId: 'm1' });
    expect(r?.alternatives.map((x) => x.taskId)).toEqual(['b']);
  });
  it('skips done, archived, other-project, non-task and unknown hits; null without hits', () => {
    const idx = [entry('a', { status: 'done' }), entry('b', { archivedAt: '2026-01-01T00:00:00Z' }), entry('d')];
    const hits = [
      hit('a', 0.9),
      hit('b', 0.9),
      hit('c', 0.9),
      hit('d', 0.9, { projectId: 'p2' }),
      hit('d', 0.9, { kind: 'note' }),
    ];
    expect(recommend(hits, 'p1', idx)).toBeNull();
    expect(recommend([], 'p1', idx)).toBeNull();
  });
});

describe('applyPrefill', () => {
  it('merges labels, keeps the milestone when the task has none, and returns the previous values', () => {
    const r = applyPrefill({ milestoneId: null, labelIds: ['l2'] }, { milestoneId: 'mx', labelIds: ['l1'] });
    expect(r.next).toEqual({ milestoneId: 'mx', labelIds: ['l1', 'l2'] });
    expect(r.prev).toEqual({ milestoneId: 'mx', labelIds: ['l1'] });
  });
});
