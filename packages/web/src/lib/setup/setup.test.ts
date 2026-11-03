import { describe, expect, it } from 'vitest';
import {
  nextSetupStep,
  notificationsConfigured,
  profileSetupSteps,
  projectSetupSteps,
  setupComplete,
  setupDoneCount,
  setupPercent,
  setupValueText,
} from './setup';

const project = { id: 'p 1', repoUrl: null, definitionOfDone: [], taskCounts: { done: 0 } };
const enabled = { global: { kinds: { needsInput: { channels: ['inApp' as const] } } } };

describe('projectSetupSteps', () => {
  it('starts with nothing done and links every step to its section', () => {
    const steps = projectSetupSteps({ project });
    expect(steps).toHaveLength(8);
    expect(setupDoneCount(steps)).toBe(0);
    expect(steps.find((s) => s.id === 'dod')?.href).toBe('/projects/p%201/settings#dod');
    expect(steps.find((s) => s.id === 'repo')?.href).toBe('/projects/p%201/settings#general');
    expect(steps.every((s) => s.href.startsWith('/'))).toBe(true);
  });

  it('derives each step from the data', () => {
    const steps = projectSetupSteps({
      project: { ...project, repoUrl: 'https://github.com/a/b', definitionOfDone: [{}], taskCounts: { done: 2 } },
      labelCount: 1,
      templateCount: 1,
      githubConfigured: true,
      notificationSettings: enabled,
      agentCount: 3,
    });
    expect(setupComplete(steps)).toBe(true);
    expect(nextSetupStep(steps)).toBeNull();
  });

  it('names the first open step', () => {
    const steps = projectSetupSteps({ project: { ...project, repoUrl: 'x' }, labelCount: 0 });
    expect(nextSetupStep(steps)?.id).toBe('dod');
  });
});

describe('profileSetupSteps', () => {
  it('has e-mail and notifications, plus devices only when the count is known', () => {
    expect(profileSetupSteps({ me: { user: { email: null } } }).map((s) => s.id)).toEqual(['email', 'notifications']);
    const all = profileSetupSteps({ me: { user: { email: 'a@b.c' } }, notificationSettings: enabled, deviceCount: 1 });
    expect(all.map((s) => s.id)).toEqual(['email', 'notifications', 'device']);
    expect(setupComplete(all)).toBe(true);
  });
});

describe('helpers', () => {
  it('notificationsConfigured ignores kinds without channels', () => {
    expect(notificationsConfigured(undefined)).toBe(false);
    expect(notificationsConfigured({ global: { kinds: { needsInput: { channels: [] } } } })).toBe(false);
    expect(notificationsConfigured(enabled)).toBe(true);
  });
  it('formats the aria value text and the percent', () => {
    expect(setupValueText(3, 8)).toBe('3 of 8 done');
    expect(setupPercent(3, 8)).toBe(38);
    expect(setupPercent(0, 0)).toBe(0);
  });
});
