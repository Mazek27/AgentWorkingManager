import type { TimeTravelTask } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  clampMoment,
  diffSummary,
  fieldsText,
  parseAt,
  restoreScope,
  timeTravelColumns,
  timeTravelStatusLabel,
} from './timeTravel';

const task = (id: string, status: string, over: Partial<TimeTravelTask> = {}): TimeTravelTask => ({
  id,
  title: id,
  status,
  position: 1,
  assignedAgentId: null,
  milestoneId: null,
  archived: false,
  priority: 'p2',
  labels: [],
  deletedLabels: 0,
  subtaskCounts: {},
  change: null,
  changedFields: [],
  unknown: [],
  ...over,
});

describe('parseAt', () => {
  it('normalises a date to ISO and rejects junk', () => {
    expect(parseAt('2026-10-08T12:00:00+02:00')).toBe('2026-10-08T10:00:00.000Z');
    expect(parseAt('yesterday')).toBeNull();
    expect(parseAt(null)).toBeNull();
    expect(parseAt('')).toBeNull();
  });
});

describe('timeTravelColumns', () => {
  it('keeps the four known columns, adds unknown statuses after them, hides archived tasks that did not change', () => {
    const cols = timeTravelColumns([
      task('a', 'done'),
      task('b', 'some_future_status'),
      task('c', 'todo'),
      task('d', 'done', { archived: true }),
    ]);
    expect(cols.map((c) => [c.label, c.tasks.map((t) => t.id)])).toEqual([
      ['To do', ['c']],
      ['In progress', []],
      ['Blocked', []],
      ['Done', ['a']],
      ['some future status', ['b']],
    ]);
    // In review (review gate) is a known column, shown only when a task was in review at the moment.
    expect(
      timeTravelColumns([task('a', 'done'), task('r', 'in_review')]).map((c) => [c.label, c.tasks.map((t) => t.id)]),
    ).toEqual([
      ['To do', []],
      ['In progress', []],
      ['Blocked', []],
      ['In review', ['r']],
      ['Done', ['a']],
    ]);
    expect(
      timeTravelColumns([task('d', 'done', { archived: true })], true).find((c) => c.status === 'done')!.tasks,
    ).toHaveLength(1);
    // An archived task that differs from now is counted by the diff summary and the restore, so it is shown.
    const changed = task('e', 'done', { archived: true, change: 'changed', changedFields: ['title'] });
    expect(
      timeTravelColumns([changed])
        .find((c) => c.status === 'done')!
        .tasks.map((t) => t.id),
    ).toEqual(['e']);
  });

  it('labels opaque statuses', () => {
    expect(timeTravelStatusLabel('blocked')).toBe('Blocked');
    expect(timeTravelStatusLabel('in_review')).toBe('In review');
    expect(timeTravelStatusLabel('some_future_status')).toBe('some future status');
  });
});

describe('wording', () => {
  it('names fields, scopes and differences for people', () => {
    expect(fieldsText(['title', 'assignedAgentId', 'blockedBy', 'subtasks', 'fields'])).toBe(
      'title, assignee, dependencies, subtasks, custom fields',
    );
    expect(restoreScope({ tasks: 3, subtasks: 1 })).toBe('3 tasks and 1 subtask');
    expect(restoreScope({ tasks: 0, subtasks: 2 })).toBe('2 subtasks');
    expect(restoreScope({ tasks: 0, subtasks: 0 })).toBe('nothing');
    expect(
      diffSummary({
        tasks: [task('a', 'todo', { change: 'changed' }), task('b', 'todo', { change: 'removed' }), task('c', 'todo')],
        added: [{ id: 'x', title: 'x', status: 'todo' }],
      }),
    ).toBe('1 changed · 1 removed since · 1 added since');
    expect(diffSummary({ tasks: [task('a', 'todo')], added: [] })).toBe('Same as now');
  });
});

describe('clampMoment', () => {
  it('clamps into the window and snaps to whole minutes from its start', () => {
    const from = 1_000_000;
    const to = from + 10 * 60_000 + 30_000;
    expect(clampMoment(from - 1, from, to)).toBe(from);
    expect(clampMoment(to + 1, from, to)).toBe(to);
    expect(clampMoment(from + 90_000, from, to)).toBe(from + 60_000);
  });
});
