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
    expect(invalidatedBy({ type: 'activity.added', projectId: 'p', taskId: 't' })).not.toContainEqual([
      'note-versions',
      't',
    ]);
  });
});

describe('invalidateForEvent: project access', () => {
  it('project.deleted refreshes the project list and the notifications, not the gone project', () => {
    const calls = invalidatedBy({ type: 'project.deleted', projectId: 'p' });
    expect(calls).toContainEqual(keys.projects());
    expect(calls).toContainEqual(keys.notifications());
    expect(calls).not.toContainEqual(keys.project('p'));
  });

  it('project.changed refreshes the project access and the memberships; task.changed does not', () => {
    const calls = invalidatedBy({ type: 'project.changed', projectId: 'p' });
    expect(calls).toContainEqual(['project', 'p', 'access']);
    expect(calls).toContainEqual(['users', 'memberships']);
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p', taskId: 't' })).not.toContainEqual([
      'project',
      'p',
      'access',
    ]);
  });
});

describe('invalidateForEvent: milestones', () => {
  it('milestone.changed refreshes the milestone list; task.changed refreshes its counts', () => {
    expect(invalidatedBy({ type: 'milestone.changed', projectId: 'p' })).toContainEqual(['milestones', 'p']);
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p', taskId: 't' })).toContainEqual(['milestones', 'p']);
    expect(invalidatedBy({ type: 'template.changed', projectId: 'p' })).not.toContainEqual(['milestones', 'p']);
  });
});

describe('invalidateForEvent: sprints', () => {
  it('sprint.changed refreshes the sprints and the task lists; task.changed refreshes the sprint stats', () => {
    const bySprint = invalidatedBy({ type: 'sprint.changed', projectId: 'p' });
    expect(bySprint).toContainEqual(['sprints', 'p']);
    expect(bySprint).toContainEqual(keys.tasks('p'));
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p', taskId: 't' })).toContainEqual(['sprints', 'p']);
    expect(invalidatedBy({ type: 'milestone.changed', projectId: 'p' })).not.toContainEqual(['sprints', 'p']);
  });
});

describe('invalidateForEvent: schedules', () => {
  it('schedule.changed refreshes the schedules; template / milestone changes too (they show by name)', () => {
    expect(invalidatedBy({ type: 'schedule.changed', projectId: 'p' })).toContainEqual(['schedules', 'p']);
    expect(invalidatedBy({ type: 'template.changed', projectId: 'p' })).toContainEqual(['schedules', 'p']);
    expect(invalidatedBy({ type: 'milestone.changed', projectId: 'p' })).toContainEqual(['schedules', 'p']);
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p', taskId: 't' })).not.toContainEqual(['schedules', 'p']);
  });
});

describe('invalidateForEvent: decisions', () => {
  it('decision.changed refreshes every decision list of the project; task.changed only the decisions of that task', () => {
    expect(invalidatedBy({ type: 'decision.changed', projectId: 'p' })).toEqual([['decisions', 'p']]);
    const byTask = invalidatedBy({ type: 'task.changed', projectId: 'p', taskId: 't' });
    expect(byTask).toContainEqual(['decisions', 'p', 't']);
    expect(byTask).not.toContainEqual(['decisions', 'p']);
    expect(byTask).not.toContainEqual(['decisions', 'p', 'all']);
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p' }).some((k) => k?.[0] === 'decisions')).toBe(false);
    const prefix = keys.decisions('p');
    expect(keys.decisionsFor('p').slice(0, prefix.length)).toEqual([...prefix]);
    expect(keys.decisionsFor('p', 't').slice(0, prefix.length)).toEqual([...prefix]);
  });
});

describe('invalidateForEvent: labels', () => {
  it('label.changed refreshes the label list and the schedules (label names); task.changed refreshes its counts', () => {
    expect(invalidatedBy({ type: 'label.changed', projectId: 'p' })).toEqual([
      ['labels', 'p'],
      ['schedules', 'p'],
      ['task'],
    ]);
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p' })).toContainEqual(['labels', 'p']);
    expect(invalidatedBy({ type: 'milestone.changed', projectId: 'p' })).not.toContainEqual(['labels', 'p']);
  });
});

describe('invalidateForEvent: fields', () => {
  it('field.changed refreshes both field list variants of the project; the prefix covers them', () => {
    expect(invalidatedBy({ type: 'field.changed', projectId: 'p' })).toEqual([['fields', 'p']]);
    const prefix = keys.fields('p');
    expect(keys.fieldsList('p', true).slice(0, prefix.length)).toEqual([...prefix]);
    expect(keys.fieldsList('p', false).slice(0, prefix.length)).toEqual([...prefix]);
  });
});

describe('invalidateForEvent: views', () => {
  it('view.changed refreshes the saved views of the project only', () => {
    expect(invalidatedBy({ type: 'view.changed', projectId: 'p' })).toEqual([['views', 'p']]);
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p' })).not.toContainEqual(['views', 'p']);
  });
});

describe('invalidateForEvent: metrics', () => {
  it('activity.added refreshes every metrics query of the project; a heartbeat does not', () => {
    expect(invalidatedBy({ type: 'activity.added', projectId: 'p' })).toContainEqual(['metrics', 'p']);
    expect(invalidatedBy({ type: 'agent.changed', projectId: 'p' })).not.toContainEqual(['metrics', 'p']);
    const prefix = keys.metrics('p');
    expect(keys.metricsFor('p', '7d', true, 8).slice(0, prefix.length)).toEqual([...prefix]);
  });
});

describe('invalidateForEvent: timeline', () => {
  it('activity.added refreshes every timeline range of the project; a heartbeat does not', () => {
    expect(invalidatedBy({ type: 'activity.added', projectId: 'p' })).toContainEqual(['timeline', 'p']);
    expect(invalidatedBy({ type: 'agent.changed', projectId: 'p' })).not.toContainEqual(['timeline', 'p']);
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
    expect(calls).toEqual([
      ['webhooks', 'p'],
      ['project', 'p', 'digest-settings'],
      ['notifications', 'settings'],
      ['webhookDeliveries', 'w'],
    ]);
    const prefix = keys.webhookDeliveries('w');
    expect(keys.webhookDeliveriesFor('w', 'failed').slice(0, prefix.length)).toEqual([...prefix]);
    expect(invalidatedBy({ type: 'webhook.changed', projectId: 'p' })).toEqual([
      ['webhooks', 'p'],
      ['project', 'p', 'digest-settings'],
      ['notifications', 'settings'],
    ]);
  });
});

describe('invalidateForEvent: board review', () => {
  it('review.changed refreshes the review settings of that project only', () => {
    expect(invalidatedBy({ type: 'review.changed', projectId: 'p' })).toEqual([['review', 'p']]);
    expect(keys.reviewSettings('p')).toEqual(['review', 'p', 'settings']);
    expect(keys.reviewSettings('p').slice(0, 2)).toEqual([...keys.review('p')]);
  });
});

describe('invalidateForEvent: cross-project lists (useQuestionsAcross, useAgents)', () => {
  it('question.changed refreshes the cross-project and per-project question lists and the project counts', () => {
    const calls = invalidatedBy({ type: 'question.changed', projectId: 'p', taskId: 't' });
    expect(calls).toContainEqual(['questions', 'p']);
    expect(calls).toContainEqual(['questions-across']);
    expect(calls).toContainEqual(['projects']);
    // task.changed refreshes the project counts but not the question lists (closing a task emits question.changed).
    const onTask = invalidatedBy({ type: 'task.changed', projectId: 'p', taskId: 't' });
    expect(onTask).toContainEqual(['projects']);
    expect(onTask).not.toContainEqual(['questions', 'p']);
    expect(onTask).not.toContainEqual(['questions-across']);
    // The cross-project keys are status variants under the questions-across prefix.
    const prefix = keys.questionsAcross();
    expect([...keys.questionsAcross('open')].slice(0, prefix.length)).toEqual([...prefix]);
    expect(invalidatedBy({ type: 'agent.changed', projectId: 'p' })).not.toContainEqual(['questions', 'p']);
  });

  it('agent.changed (a heartbeat) refetches only the agent lists, not the board, overview, workers, metrics or timeline', () => {
    expect(invalidatedBy({ type: 'agent.changed', projectId: 'p' })).toEqual([
      keys.agents(),
      keys.agentsWithRemoved(),
      keys.agentsFor('p'),
    ]);
    expect(invalidatedBy({ type: 'question.changed', projectId: 'p', taskId: 't' })).not.toContainEqual(['agents']);
  });
});

describe('invalidateForEvent: note entries and documents', () => {
  it("task.changed refreshes the task's note-entries and documents queries", () => {
    const invalidated = invalidatedBy({ type: 'task.changed', projectId: 'p', taskId: 't' });
    expect(invalidated).toContainEqual(['note-entries', 't']);
    expect(invalidated).toContainEqual(['documents', 't']);
    expect(keys.noteEntries('t')).toEqual(['note-entries', 't']);
    expect(keys.documents('t')).toEqual(['documents', 't']);
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p' })).not.toContainEqual(
      expect.arrayContaining(['note-entries']),
    );
  });
});

describe('invalidateForEvent: watchers and notifications', () => {
  it('watchers.changed refreshes the task watcher list only', () => {
    expect(invalidatedBy({ type: 'watchers.changed', projectId: 'p', taskId: 't' })).toEqual([keys.taskWatchers('t')]);
    expect(invalidatedBy({ type: 'watchers.changed', projectId: 'p' })).toEqual([]);
  });

  it('notification.changed refreshes the feed and settings through one prefix', () => {
    expect(invalidatedBy({ type: 'notification.changed', projectId: 'p', userId: 'u' })).toEqual([['notifications']]);
    expect(keys.notificationFeed(true).slice(0, 1)).toEqual([...keys.notifications()]);
    expect(keys.notificationSettings().slice(0, 1)).toEqual([...keys.notifications()]);
    // Own root: a task event refreshes the detail without its watchers.
    expect(keys.taskWatchers('t').slice(0, 2)).not.toEqual([...keys.task('t')]);
  });
});

describe('invalidateForEvent: comments', () => {
  it('comment.changed refreshes the comment pages and the task detail of the task only', () => {
    expect(invalidatedBy({ type: 'comment.changed', projectId: 'p', taskId: 't' })).toEqual([
      keys.comments('t'),
      keys.task('t'),
    ]);
  });

  it('comment.changed without a task invalidates nothing', () => {
    expect(invalidatedBy({ type: 'comment.changed', projectId: 'p' })).toEqual([]);
  });

  it('the comments key has its own root (not a child of the task key)', () => {
    expect(keys.comments('t').slice(0, 2)).not.toEqual([...keys.task('t')]);
  });
});

describe('invalidateForEvent: project key', () => {
  it('project.changed refreshes the task lists (task keys carry the project key)', () => {
    expect(invalidatedBy({ type: 'project.changed', projectId: 'p' })).toContainEqual(keys.tasks('p'));
  });
});

describe('invalidateForEvent: devices', () => {
  it('device.changed (board-wide) refreshes the devices list only', () => {
    expect(invalidatedBy({ type: 'device.changed', projectId: '_board', deviceId: 'd1' })).toEqual([['devices']]);
    expect(keys.devices()).toEqual(['devices']);
  });
});

describe('invalidateForEvent: workers', () => {
  it('worker.changed refreshes the workers lists and the worker runs of its task', () => {
    const calls = invalidatedBy({ type: 'worker.changed', projectId: 'p', taskId: 't' });
    expect(calls).toEqual([keys.allWorkers(), keys.taskWorkerRuns('t')]);
    expect(invalidatedBy({ type: 'worker.changed', projectId: 'p' })).toEqual([keys.allWorkers()]);
    const prefix = keys.allWorkers();
    expect(keys.workers('p').slice(0, 1)).toEqual([...prefix]);
    expect(keys.workers().slice(0, 1)).toEqual([...prefix]);
  });
});
