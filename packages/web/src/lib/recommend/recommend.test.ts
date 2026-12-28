import type { SearchHit, TaskIndexEntry } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { applyPrefill, recommend, recommendUrl, shouldRecommend, wordCount } from './recommend';

const hit = (id: string, extra: Partial<SearchHit> = {}): SearchHit => ({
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

describe('words', () => {
  it('needs three words', () => {
    expect(wordCount('  a  b ')).toBe(2);
    expect(shouldRecommend('fix the bug')).toBe(true);
    expect(shouldRecommend('fix bug')).toBe(false);
  });
});

describe('recommend', () => {
  it('picks the first open task and keeps the rest as alternatives', () => {
    const r = recommend([hit('a'), hit('b')], 'p1', [entry('a'), entry('b')]);
    expect(r?.top).toMatchObject({ taskId: 'a', key: 'AWM-a', label: 'Title a', milestoneId: 'm1' });
    expect(r?.alternatives.map((x) => x.taskId)).toEqual(['b']);
  });
  it('skips done, archived, other-project, non-task and unknown hits; null without hits', () => {
    const idx = [entry('a', { status: 'done' }), entry('b', { archivedAt: '2026-01-01T00:00:00Z' }), entry('d')];
    const hits = [hit('a'), hit('b'), hit('c'), hit('d', { projectId: 'p2' }), hit('d', { kind: 'note' })];
    expect(recommend(hits, 'p1', idx)).toBeNull();
    expect(recommend([], 'p1', idx)).toBeNull();
  });
});

describe('recommendUrl', () => {
  it('searches the tasks of the project matching any word when none holds all', () => {
    expect(recommendUrl(' a b ', 'p 1')).toBe(
      '/api/search?q=a%20b&kinds=task&limit=10&anyWordFallback=true&projectId=p%201',
    );
  });
});

describe('applyPrefill', () => {
  it('merges labels, keeps the milestone when the task has none, and returns the previous values', () => {
    const r = applyPrefill({ milestoneId: null, labelIds: ['l2'] }, { milestoneId: 'mx', labelIds: ['l1'] });
    expect(r.next).toEqual({ milestoneId: 'mx', labelIds: ['l1', 'l2'] });
    expect(r.prev).toEqual({ milestoneId: 'mx', labelIds: ['l1'] });
  });
});
