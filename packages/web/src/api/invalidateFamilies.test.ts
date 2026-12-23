import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { invalidateForEvent } from './invalidate';
import { keys } from './keys';

// One seeded query per key family: which of them an event invalidates is pinned here, so moving a key between roots
// (or an event that starts hitting a family it must not) fails a test. `p` / `t` are the event's project / task.
const FAMILIES = {
  projects: keys.projects(),
  project: keys.project('p'),
  projectAccess: keys.projectAccess('p'),
  tasks: keys.tasks('p'),
  tasksFiltered: [...keys.tasks('p'), { status: 'todo' }],
  taskRelations: keys.taskRelations('p'),
  taskPages: keys.taskPages('p', { status: ['todo'], limit: 50 }),
  taskIndex: keys.taskIndex('p', false),
  timeTravel: keys.timeTravel('p', '2026-01-01T00:00:00.000Z'),
  sprintPlan: keys.sprintPlan('p', 's', 'todo'),
  milestoneTasks: keys.milestoneTasks('p', 'm'),
  taskDetail: keys.task('t'),
  taskWatchers: keys.taskWatchers('t'),
  taskActivity: keys.taskActivity('t', false),
  comments: keys.comments('t'),
  taskWorkerRuns: keys.taskWorkerRuns('t'),
  taskHandoffs: keys.taskHandoffs('t'),
  noteVersions: keys.noteVersions('t'),
  noteEntries: keys.noteEntryPages('t'),
  documents: keys.documentVersions('t', 'd'),
  decisionsOfTask: keys.decisionsFor('p', 't'),
  milestones: keys.milestones('p'),
  milestonesPage: keys.milestonesPage('p', 1),
  forecast: keys.milestoneForecast('p', 'm'),
  sprints: keys.sprints('p'),
  labels: keys.labels('p'),
  questions: [...keys.questions('p'), 'open'],
  trash: keys.trash('p'),
  overview: keys.overview(),
  activity: keys.activity('p'),
  metrics: keys.metricsFor('p', '7d', false, 8),
  timeline: keys.timelineFor('p', '6h'),
  changelog: keys.changelogFor('p', ''),
  agents: keys.agents(),
  agentsWithRemoved: keys.agentsWithRemoved(),
  agentsFor: keys.agentsFor('p'),
  agentsEffort: keys.agentsEffort(),
  workers: keys.workers('p', false),
  messages: keys.messages('p'),
  templates: keys.templates('p'),
  schedules: keys.schedules('p'),
  review: keys.reviewSettings('p'),
  decisions: keys.decisionsFor('p'),
  views: keys.views('p'),
  fields: keys.fieldsList('p', false),
  webhooks: keys.webhooks('p'),
  notifications: keys.notificationFeed(true),
  waiting: keys.waiting(),
} as const;
type Family = keyof typeof FAMILIES;
type Ev = Parameters<typeof invalidateForEvent>[1];

/** The seeded families an event invalidates. */
const hitBy = (ev: Ev): Family[] => {
  const qc = new QueryClient();
  for (const key of Object.values(FAMILIES)) qc.setQueryData(key, 1);
  invalidateForEvent(qc, ev);
  return (Object.keys(FAMILIES) as Family[]).filter((f) => qc.getQueryState(FAMILIES[f])?.isInvalidated).sort();
};
const set = (...families: Family[]) => [...families].sort();
const ev = (type: Ev['type']): Ev => ({ type, projectId: 'p', taskId: 't' });

/** The list shapes with full task rows. */
const ROW_LISTS: Family[] = ['tasks', 'tasksFiltered', 'taskPages', 'sprintPlan', 'milestoneTasks'];

describe('invalidateForEvent: which key families each event hits', () => {
  it('task.changed hits every list shape, the detail and the aggregates it feeds', () => {
    expect(hitBy(ev('task.changed'))).toEqual(
      set(
        'projects',
        ...ROW_LISTS,
        'taskRelations',
        'taskIndex',
        'timeTravel',
        'taskDetail',
        'noteVersions',
        'noteEntries',
        'taskHandoffs',
        'documents',
        'decisionsOfTask',
        'milestones',
        'milestonesPage',
        'forecast',
        'sprints',
        'labels',
        'trash',
        'overview',
        'changelog',
        'waiting',
      ),
    );
  });

  it('subtask.changed hits row lists and time travel, not the index, relations, sprints, milestones or labels', () => {
    expect(hitBy(ev('subtask.changed'))).toEqual(
      set(...ROW_LISTS, 'timeTravel', 'taskDetail', 'noteVersions', 'overview', 'changelog', 'trash', 'agentsEffort'),
    );
  });

  it('question.changed hits row lists and the index, not relations or time travel', () => {
    expect(hitBy(ev('question.changed'))).toEqual(
      set('projects', ...ROW_LISTS, 'taskIndex', 'taskDetail', 'questions', 'overview', 'waiting'),
    );
  });

  it('agent.changed (a heartbeat) hits the agent lists only: no task list, overview, workers, metrics, timeline or detail', () => {
    expect(hitBy(ev('agent.changed'))).toEqual(set('agents', 'agentsWithRemoved', 'agentsFor'));
  });

  it('worker.changed hits the workers lists and the worker runs of its task only', () => {
    expect(hitBy(ev('worker.changed'))).toEqual(set('workers', 'taskWorkerRuns'));
    expect(hitBy({ type: 'worker.changed', projectId: 'p' })).toEqual(['workers']);
  });

  it('label.changed hits the labels, schedules and task details only (not watchers, activity, comments, worker runs)', () => {
    expect(hitBy(ev('label.changed'))).toEqual(set('labels', 'schedules', 'taskDetail'));
  });

  it('project.changed hits the project, its access, the overview and the full-row lists (not index, relations, time travel)', () => {
    expect(hitBy(ev('project.changed'))).toEqual(set('projects', 'project', 'projectAccess', 'overview', ...ROW_LISTS));
  });

  it('sprint.changed hits the sprints and the lists a sprint filter matches', () => {
    expect(hitBy(ev('sprint.changed'))).toEqual(set('sprints', 'tasks', 'tasksFiltered', 'taskPages', 'sprintPlan'));
  });

  it('milestone.changed hits milestones, forecasts, overview and schedules, no task list', () => {
    expect(hitBy(ev('milestone.changed'))).toEqual(
      set('milestones', 'milestonesPage', 'forecast', 'overview', 'schedules'),
    );
  });

  it('activity.added hits the task detail, activity, metrics and timeline, no task list', () => {
    expect(hitBy(ev('activity.added'))).toEqual(set('taskDetail', 'taskActivity', 'activity', 'metrics', 'timeline'));
  });

  it('comment.changed and watchers.changed hit their own roots', () => {
    expect(hitBy(ev('comment.changed'))).toEqual(set('comments', 'taskDetail'));
    expect(hitBy(ev('watchers.changed'))).toEqual(['taskWatchers']);
  });

  it('the single-family events hit exactly that family', () => {
    expect(hitBy(ev('message.changed'))).toEqual(['messages']);
    expect(hitBy(ev('template.changed'))).toEqual(set('templates', 'schedules'));
    expect(hitBy(ev('schedule.changed'))).toEqual(['schedules']);
    expect(hitBy(ev('review.changed'))).toEqual(['review']);
    expect(hitBy(ev('decision.changed'))).toEqual(set('decisions', 'decisionsOfTask'));
    expect(hitBy(ev('view.changed'))).toEqual(['views']);
    expect(hitBy(ev('field.changed'))).toEqual(['fields']);
    expect(hitBy(ev('webhook.changed'))).toEqual(['webhooks']);
    expect(hitBy(ev('notification.changed'))).toEqual(['notifications']);
  });
});
