import { describe, expect, it } from 'vitest';
import { orphanedByProject, projectsSubline, taskCountsRow } from './projects';

describe('projectsSubline', () => {
  it('joins the three counts with middle dots', () => {
    expect(projectsSubline({ projects: 3, agentsLive: 2, questionsWaiting: 3 })).toBe(
      '3 projects · 2 agents live · 3 questions waiting',
    );
  });

  it('uses singulars at 1 and plurals at 0', () => {
    expect(projectsSubline({ projects: 1, agentsLive: 1, questionsWaiting: 1 })).toBe(
      '1 project · 1 agent live · 1 question waiting',
    );
    expect(projectsSubline({ projects: 0, agentsLive: 0, questionsWaiting: 0 })).toBe(
      '0 projects · 0 agents live · 0 questions waiting',
    );
  });
});

describe('taskCountsRow', () => {
  it('lists the non-zero statuses in board order with lowercase labels', () => {
    expect(taskCountsRow({ todo: 3, in_progress: 2, blocked: 1, done: 2 })).toEqual([
      '3 to do',
      '2 in progress',
      '1 blocked',
      '2 done',
    ]);
    expect(taskCountsRow({ todo: 2, in_progress: 0, blocked: 0, done: 6 })).toEqual(['2 to do', '6 done']);
  });

  it('is empty without tasks', () => {
    expect(taskCountsRow({ todo: 0, in_progress: 0, blocked: 0, done: 0 })).toEqual([]);
  });
});

describe('orphanedByProject', () => {
  it('counts orphaned open tasks per project and skips the rest', () => {
    const t = (projectId: string, orphaned: boolean, status: 'todo' | 'in_progress' | 'done' = 'in_progress') => ({
      projectId,
      orphaned,
      status,
    });
    const map = orphanedByProject([t('a', true), t('a', true), t('a', false), t('b', true, 'done'), t('c', false)]);
    expect(map.get('a')).toBe(2);
    expect(map.has('b')).toBe(false);
    expect(map.has('c')).toBe(false);
  });
});
