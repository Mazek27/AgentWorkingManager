import { describe, expect, it } from 'vitest';
import type { Trash } from '@awm/shared';
import {
  deleteSubtaskText,
  deleteTaskText,
  deletedBannerText,
  showTrashToggle,
  toggleTrashParam,
  trashCount,
  trashLabel,
} from './trash';

describe('confirm texts', () => {
  it('say "move to the trash" and mention open subtasks', () => {
    expect(deleteTaskText('Fix login', { total: 0, done: 0 })).toBe(
      'Move task "Fix login" to the trash? You can restore it from the project\'s Trash.',
    );
    expect(deleteTaskText('Fix login', { total: 3, done: 1 })).toBe(
      'Move task "Fix login" and its 3 subtasks (2 open) to the trash? You can restore it from the project\'s Trash.',
    );
    expect(deleteTaskText('X', { total: 1, done: 1 })).toContain('and its 1 subtask to the trash');
    expect(deleteSubtaskText('Step')).toBe('Move subtask "Step" to the trash? You can restore it from the project\'s Trash.');
  });
});

describe('trash toggle', () => {
  const trash = (tasks: number, subtasks: number) =>
    ({ tasks: Array.from({ length: tasks }, () => ({})), subtasks: Array.from({ length: subtasks }, () => ({})) }) as unknown as Trash;

  it('counts deleted tasks and subtasks; shows while non-empty or open', () => {
    expect(trashCount(undefined)).toBe(0);
    expect(trashCount(trash(2, 3))).toBe(5);
    expect(trashLabel(5)).toBe('Trash (5)');
    expect(showTrashToggle(0, false)).toBe(false);
    expect(showTrashToggle(0, true)).toBe(true);
    expect(showTrashToggle(1, false)).toBe(true);
  });

  it('toggles trash=1 and keeps the other params', () => {
    const on = toggleTrashParam(new URLSearchParams('status=todo&q=x'));
    expect(on.toString()).toBe('status=todo&q=x&trash=1');
    expect(toggleTrashParam(on).toString()).toBe('status=todo&q=x');
  });
});

describe('deletedBannerText', () => {
  it('says how long the task has been in the trash', () => {
    const now = Date.parse('2026-10-08T12:00:00.000Z');
    expect(deletedBannerText('2026-10-08T10:00:00.000Z', now)).toMatch(/^In the trash since 2h ago\./);
  });
});
