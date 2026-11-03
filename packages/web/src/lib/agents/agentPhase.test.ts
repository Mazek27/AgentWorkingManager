import { describe, expect, it } from 'vitest';
import { agentPhase, showsWorkingPill } from './agentPhase';

const NOW = Date.parse('2026-01-01T12:00:00Z');
const live = { lastSeenAt: '2026-01-01T11:59:50Z', staleAt: null };
const idle = { lastSeenAt: '2026-01-01T11:50:00Z', staleAt: null };
const stale = { lastSeenAt: '2026-01-01T10:00:00Z', staleAt: '2026-01-01T10:30:00Z' };

describe('agentPhase', () => {
  it('names the current step with its title', () => {
    const subtasks = [
      { title: 'plan', status: 'done' },
      { title: 'tests', status: 'in_progress' },
      { title: 'ship', status: 'todo' },
    ];
    expect(agentPhase(live, { status: 'in_progress', subtasks }, NOW).label).toBe('step 2/3: tests');
  });
  it('falls back to counts, then Working', () => {
    expect(agentPhase(live, { status: 'in_progress', subtaskCounts: { total: 7, done: 2 } }, NOW).label).toBe(
      'step 3/7',
    );
    expect(agentPhase(live, { status: 'in_progress' }, NOW).label).toBe('Working');
  });
  it('waiting on a human beats the step; review, pause, stale', () => {
    const base = { status: 'in_progress', subtaskCounts: { total: 3, done: 0 } };
    expect(agentPhase(live, { ...base, openQuestions: 1 }, NOW).label).toBe('Waiting for your answer');
    expect(agentPhase(live, { status: 'in_review' }, NOW).label).toBe('In review');
    expect(agentPhase({ ...live, pausedAt: '2026-01-01T11:00:00Z' }, base, NOW).label).toBe('Paused');
    expect(agentPhase(stale, base, NOW).label).toBe('Stopped responding');
    expect(agentPhase(live, { ...base, orphaned: true }, NOW).label).toBe('Stopped responding');
  });
  it('is done with the elapsed time when the task is done', () => {
    expect(agentPhase(live, { status: 'done', actualMinutes: 5 }, NOW)).toMatchObject({
      label: 'Done',
      done: true,
      elapsedMs: 300_000,
    });
    expect(agentPhase(null, { status: 'done' }, NOW).elapsedMs).toBeUndefined();
  });
});

describe('showsWorkingPill', () => {
  it('only for a live agent on open work, or a done task with a duration', () => {
    expect(showsWorkingPill(live, { status: 'in_progress' }, NOW)).toBe(true);
    expect(showsWorkingPill(idle, { status: 'in_progress' }, NOW)).toBe(false);
    expect(showsWorkingPill(null, { status: 'in_progress' }, NOW)).toBe(false);
    expect(showsWorkingPill(live, { status: 'todo' }, NOW)).toBe(false);
    expect(showsWorkingPill(live, { status: 'done', actualMinutes: 3 }, NOW)).toBe(true);
    expect(showsWorkingPill(live, { status: 'done' }, NOW)).toBe(false);
  });
});
