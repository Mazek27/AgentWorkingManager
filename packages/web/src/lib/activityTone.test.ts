import { describe, expect, it } from 'vitest';
import type { Activity } from '@awm/shared';
import { activityTone } from './activityTone';

const row = (type: Activity['type'], payload: Record<string, unknown> = {}) => ({ type, payload });

describe('activityTone', () => {
  it('questions are purple', () => {
    expect(activityTone(row('question.asked', { question: 'Skip?' }))).toBe('purple');
    expect(activityTone(row('question.answered', { answer: 'yes' }))).toBe('purple');
  });

  it('status changes follow the target status: done green, blocked amber, in progress blue, todo neutral', () => {
    expect(activityTone(row('task.status_changed', { from: 'in_progress', to: 'done' }))).toBe('green');
    expect(activityTone(row('task.status_changed', { from: 'in_progress', to: 'blocked' }))).toBe('amber');
    expect(activityTone(row('task.status_changed', { from: 'todo', to: 'in_progress' }))).toBe('accent');
    expect(activityTone(row('task.status_changed', { from: 'done', to: 'todo' }))).toBe('neutral');
    expect(activityTone(row('subtask.status_changed', { from: 'in_progress', to: 'done' }))).toBe('green');
    expect(activityTone(row('subtask.status_changed', { from: 'todo', to: 'blocked' }))).toBe('amber');
  });

  it('claims and subtask work are blue', () => {
    expect(activityTone(row('task.claimed'))).toBe('accent');
    expect(activityTone(row('subtask.created', { title: 'x' }))).toBe('accent');
    expect(activityTone(row('subtask.updated', { changed: ['title'] }))).toBe('accent');
  });

  it('everything else is neutral', () => {
    expect(activityTone(row('note.added', { text: 'hi' }))).toBe('neutral');
    expect(activityTone(row('task.created', { title: 'x' }))).toBe('neutral');
    expect(activityTone(row('task.updated', { changed: ['title'] }))).toBe('neutral');
    expect(activityTone(row('question.cancelled'))).toBe('neutral');
    expect(activityTone(row('links.changed'))).toBe('neutral');
  });
});
