import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { invalidateForEvent } from './invalidate';
import { keys } from './keys';

const invalidatedBy = (ev: Parameters<typeof invalidateForEvent>[1]) => {
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
  invalidateForEvent(qc, ev);
  return spy.mock.calls.map(([filters]) => filters?.queryKey);
};

describe('invalidateForEvent: notes history', () => {
  it('task.changed and subtask.changed refresh every notes-history list of the task', () => {
    for (const type of ['task.changed', 'subtask.changed'] as const) {
      expect(invalidatedBy({ type, projectId: 'p', taskId: 't' })).toContainEqual(['note-versions', 't']);
    }
  });

  it('the prefix key covers the task variant and the subtask variants', () => {
    const prefix = keys.noteVersionsOf('t');
    expect(keys.noteVersions('t').slice(0, prefix.length)).toEqual([...prefix]);
    expect(keys.noteVersions('t', 's').slice(0, prefix.length)).toEqual([...prefix]);
    expect(keys.noteVersions('t')).not.toEqual(keys.noteVersions('t', 's'));
  });

  it('project-level events without a task do not touch notes history', () => {
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p' })).not.toContainEqual(
      expect.arrayContaining(['note-versions']),
    );
    expect(invalidatedBy({ type: 'activity.added', projectId: 'p', taskId: 't' })).not.toContainEqual(['note-versions', 't']);
  });
});

describe('invalidateForEvent: milestones', () => {
  it('milestone.changed refreshes the milestone list; task.changed refreshes its counts', () => {
    expect(invalidatedBy({ type: 'milestone.changed', projectId: 'p' })).toContainEqual(['milestones', 'p']);
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p', taskId: 't' })).toContainEqual(['milestones', 'p']);
    expect(invalidatedBy({ type: 'template.changed', projectId: 'p' })).not.toContainEqual(['milestones', 'p']);
  });
});

describe('invalidateForEvent: metrics', () => {
  it('activity.added and agent.changed refresh every metrics query of the project', () => {
    expect(invalidatedBy({ type: 'activity.added', projectId: 'p' })).toContainEqual(['metrics', 'p']);
    expect(invalidatedBy({ type: 'agent.changed', projectId: 'p' })).toContainEqual(['metrics', 'p']);
    const prefix = keys.metrics('p');
    expect(keys.metricsFor('p', '7d', true).slice(0, prefix.length)).toEqual([...prefix]);
  });
});

describe('invalidateForEvent: timeline', () => {
  it('activity.added and agent.changed refresh every timeline range of the project', () => {
    expect(invalidatedBy({ type: 'activity.added', projectId: 'p' })).toContainEqual(['timeline', 'p']);
    expect(invalidatedBy({ type: 'agent.changed', projectId: 'p' })).toContainEqual(['timeline', 'p']);
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p' })).not.toContainEqual(['timeline', 'p']);
    const prefix = keys.timeline('p');
    expect(keys.timelineFor('p', '6h').slice(0, prefix.length)).toEqual([...prefix]);
  });
});

describe('invalidateForEvent: changelog', () => {
  it('task.changed and subtask.changed refresh every changelog preview of the project', () => {
    for (const type of ['task.changed', 'subtask.changed'] as const) {
      expect(invalidatedBy({ type, projectId: 'p', taskId: 't' })).toContainEqual(['changelog', 'p']);
    }
    expect(invalidatedBy({ type: 'agent.changed', projectId: 'p' })).not.toContainEqual(['changelog', 'p']);
    const prefix = keys.changelog('p');
    expect(keys.changelogFor('p', '?format=md').slice(0, prefix.length)).toEqual([...prefix]);
  });
});

describe('invalidateForEvent: trash', () => {
  it('task.changed and subtask.changed refresh the project trash; other events do not', () => {
    for (const type of ['task.changed', 'subtask.changed'] as const) {
      expect(invalidatedBy({ type, projectId: 'p', taskId: 't' })).toContainEqual(['trash', 'p']);
    }
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p' })).toContainEqual(['trash', 'p']);
    expect(invalidatedBy({ type: 'activity.added', projectId: 'p' })).not.toContainEqual(['trash', 'p']);
  });
});

describe('invalidateForEvent: webhooks', () => {
  it('webhook.changed refreshes the project list of webhooks and every delivery log of that webhook', () => {
    const calls = invalidatedBy({ type: 'webhook.changed', projectId: 'p', webhookId: 'w' });
    expect(calls).toEqual([['webhooks', 'p'], ['webhookDeliveries', 'w']]);
    const prefix = keys.webhookDeliveries('w');
    expect(keys.webhookDeliveriesFor('w', 'failed').slice(0, prefix.length)).toEqual([...prefix]);
    expect(invalidatedBy({ type: 'webhook.changed', projectId: 'p' })).toEqual([['webhooks', 'p']]);
  });
});
