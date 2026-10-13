import { describe, expect, it } from 'vitest';
import { SEARCH_MARK_END as E, SEARCH_MARK_START as S, type ProjectWithCounts, type SearchHit } from '@awm/shared';
import {
  filterActions,
  hitHref,
  itemHref,
  itemTask,
  matchProjects,
  moveCursor,
  paletteGroups,
  plainText,
  splitMarks,
  taskActions,
  toggleLabel,
} from './search';

const hit = (over: Partial<SearchHit>): SearchHit => ({
  kind: 'task',
  id: 't1',
  projectId: 'p1',
  projectName: 'AWM',
  taskId: 't1',
  taskTitle: 'Deploy',
  taskStatus: 'todo',
  archived: false,
  title: 'Deploy',
  snippet: '',
  fromName: null,
  ...over,
});
const project = (id: string, name: string) => ({ id, name }) as ProjectWithCounts;

describe('splitMarks / plainText', () => {
  it('splits at the mark characters', () => {
    expect(splitMarks(`a ${S}proxy${E} b ${S}x${E}`)).toEqual([
      { text: 'a ', mark: false },
      { text: 'proxy', mark: true },
      { text: ' b ', mark: false },
      { text: 'x', mark: true },
    ]);
    expect(splitMarks('')).toEqual([]);
    expect(plainText(`${S}Zażółć${E} gęślą`)).toBe('Zażółć gęślą');
  });
});

describe('hrefs', () => {
  it('task-bound hits open the task, messages and project notes the Notes tab, projects the board', () => {
    expect(hitHref(hit({ kind: 'subtask', id: 's1' }))).toBe('/projects/p1/tasks/t1');
    expect(hitHref(hit({ kind: 'message', id: 'm1', taskId: null }))).toBe('/projects/p1/notes');
    expect(hitHref(hit({ kind: 'decision', id: 'd1', taskId: null }))).toBe('/projects/p1/notes');
    expect(hitHref(hit({ kind: 'document', id: 'x1' }))).toBe('/projects/p1/tasks/t1');
    expect(hitHref(hit({ kind: 'comment', id: 'c1' }))).toBe('/projects/p1/tasks/t1#comment-c1');
    expect(itemHref({ type: 'project', key: 'project:p2', project: project('p2', 'x') })).toBe('/projects/p2');
  });
});

describe('matchProjects / paletteGroups', () => {
  const projects = [project('p1', 'AgentWorkingManager'), project('p2', 'Zażółć'), project('p3', 'docs')];
  it('matches every word, ignoring case and diacritics; empty lists all (capped)', () => {
    expect(matchProjects(projects, 'agent manager').map((p) => p.id)).toEqual(['p1']);
    expect(matchProjects(projects, 'ZAZ').map((p) => p.id)).toEqual(['p2']);
    expect(matchProjects(projects, '')).toHaveLength(3);
    expect(matchProjects(projects, '', 2)).toHaveLength(2);
  });
  it('lists projects first, then hits by kind in a fixed order, keeping the rank order inside a group', () => {
    const groups = paletteGroups([projects[0]!], [
      hit({ kind: 'message', id: 'm1', taskId: null }),
      hit({ id: 't2' }),
      hit({ kind: 'subtask', id: 's1' }),
      hit({ id: 't1' }),
    ]);
    expect(groups.map((g) => [g.label, g.items.map((i) => i.key)])).toEqual([
      ['Projects', ['project:p1']],
      ['Tasks', ['task:t2', 'task:t1']],
      ['Subtasks', ['subtask:s1']],
      ['Messages', ['message:m1']],
    ]);
  });
});

describe('itemTask / moveCursor', () => {
  it('has a task for task-bound hits only', () => {
    expect(itemTask({ type: 'hit', key: 'k', hit: hit({ kind: 'note', id: 'n1', title: '' }) })).toEqual({ taskId: 't1', projectId: 'p1', title: 'Deploy' });
    expect(itemTask({ type: 'hit', key: 'k', hit: hit({ kind: 'message', taskId: null, taskTitle: null }) })).toBeNull();
    expect(itemTask({ type: 'project', key: 'k', project: project('p1', 'x') })).toBeNull();
    expect(itemTask(undefined)).toBeNull();
  });
  it('clamps without wrapping', () => {
    expect(moveCursor(0, 3, -1)).toBe(0);
    expect(moveCursor(1, 3, 1)).toBe(2);
    expect(moveCursor(2, 3, 1)).toBe(2);
    expect(moveCursor(0, 0, 1)).toBe(-1);
  });
});

describe('taskActions', () => {
  const ctx = {
    task: { status: 'in_progress' as const, milestoneId: 'm1', labels: [{ id: 'l1' }] },
    milestones: [
      { id: 'm1', name: 'Infra' },
      { id: 'm2', name: 'Web' },
    ],
    labels: [
      { id: 'l1', name: 'bug' },
      { id: 'l2', name: 'docs' },
    ],
    showReview: false,
  };
  it('lists open, copy, statuses (in_review only with the gate), milestones (+ none) and labels with their state', () => {
    const actions = taskActions(ctx);
    expect(actions.map((a) => a.label)).toEqual([
      'Open task',
      'Copy task id',
      'Status: To do',
      'Status: In progress',
      'Status: Done',
      'Status: Blocked',
      'Milestone: Infra',
      'Milestone: Web',
      'Milestone: none',
      'Label: bug',
      'Label: docs',
    ]);
    expect(actions.find((a) => a.key === 'status:in_progress')).toMatchObject({ current: true });
    expect(actions.find((a) => a.key === 'milestone:m1')).toMatchObject({ current: true });
    expect(actions.find((a) => a.key === 'label:l1')).toMatchObject({ on: true });
    expect(actions.find((a) => a.key === 'label:l2')).toMatchObject({ on: false });
    expect(taskActions({ ...ctx, showReview: true }).some((a) => a.key === 'status:in_review')).toBe(true);
    expect(taskActions({ ...ctx, task: { ...ctx.task, milestoneId: null } }).some((a) => a.key === 'milestone:none')).toBe(false);
  });
  it('filters by every word and toggles labels', () => {
    expect(filterActions(taskActions(ctx), 'stat do').map((a) => a.key)).toEqual(['status:todo', 'status:done']);
    expect(toggleLabel([{ id: 'l1' }], 'l2')).toEqual(['l1', 'l2']);
    expect(toggleLabel([{ id: 'l1' }, { id: 'l2' }], 'l1')).toEqual(['l2']);
  });
});
