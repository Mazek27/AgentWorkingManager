import type { Activity } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AutoResumeChip, autoResumeLabel, autoResumeState } from './AutoResumeBadge';

const act = (type: Activity['type'], payload: Record<string, unknown>): Activity => ({
  id: 'a',
  projectId: 'p',
  taskId: 't',
  subtaskId: null,
  agentId: null,
  agentName: null,
  userId: null,
  userName: null,
  type,
  payload,
  createdAt: '2026-10-08T00:00:00.000Z',
});

describe('autoResumeState', () => {
  it('is null without auto-resume activity', () => {
    expect(autoResumeState([])).toBeNull();
    expect(autoResumeState([act('task.updated', {})])).toBeNull();
  });
  it('takes the highest attempt', () => {
    const s = autoResumeState([
      act('task.auto_resumed', { attempt: 2, maxAttempts: 3 }),
      act('task.auto_resumed', { attempt: 1, maxAttempts: 3 }),
    ]);
    expect(s).toEqual({ attempt: 2, maxAttempts: 3, gaveUp: false });
    expect(s && autoResumeLabel(s)).toBe('auto-resumed 2/3');
  });
  it('takes the server count over the loaded activity', () => {
    expect(autoResumeState([], 2)).toEqual({ attempt: 2, maxAttempts: 0, gaveUp: false });
  });
  it('detects give-up', () => {
    const s = autoResumeState([act('task.auto_resume_gave_up', { attempts: 2, maxAttempts: 2 })]);
    expect(s).toEqual({ attempt: 2, maxAttempts: 2, gaveUp: true });
    expect(s && autoResumeLabel(s)).toBe('auto-resume gave up (2/2)');
  });
});

describe('AutoResumeChip', () => {
  it('renders the label or nothing', () => {
    expect(renderStatic(<AutoResumeChip state={{ attempt: 1, maxAttempts: 2, gaveUp: false }} />)).toContain(
      'auto-resumed 1/2',
    );
    expect(renderStatic(<AutoResumeChip state={null} />)).toBe('');
  });
});
