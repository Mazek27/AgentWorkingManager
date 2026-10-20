import { describe, expect, it } from 'vitest';
import {
  archivedTasksHref,
  inboxQuestionHref,
  milestoneTasksHref,
  projectHref,
  taskHref,
  taskPath,
  trashHref,
} from './hrefs';

describe('hrefs', () => {
  it('builds project and task paths', () => {
    expect(projectHref('p1')).toBe('/projects/p1');
    expect(taskPath('p1', 't1')).toBe('/projects/p1/tasks/t1');
    expect(taskPath('p1', 't1', { focusQuestion: true })).toBe('/projects/p1/tasks/t1?focus=question');
  });

  it('taskHref focuses the open question when there is one', () => {
    expect(taskHref({ id: 't1', projectId: 'p1', openQuestions: 0 })).toBe('/projects/p1/tasks/t1');
    expect(taskHref({ id: 't1', projectId: 'p1', openQuestions: 2 })).toBe('/projects/p1/tasks/t1?focus=question');
  });

  it('deep-links the Inbox and the List tab views', () => {
    expect(inboxQuestionHref('q 1')).toBe('/inbox?question=q%201');
    expect(milestoneTasksHref('p1', 'm1')).toBe('/projects/p1/list?milestone=m1');
    expect(archivedTasksHref('p1')).toBe('/projects/p1/list?archived=1');
    expect(trashHref('p1')).toBe('/projects/p1/list?trash=1');
  });

  it('encodes odd ids', () => {
    expect(taskPath('p/1', 't?1')).toBe('/projects/p%2F1/tasks/t%3F1');
  });
});
