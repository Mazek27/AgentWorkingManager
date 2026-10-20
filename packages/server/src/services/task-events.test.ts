import type { ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createContext } from './context.js';
import { createServices, type Services } from './index.js';
import { emitTaskChanged, mergeTaskChanged } from './task-events.js';

const P = 'p1';
const T = 't1';
const ev = (extra: Partial<ServerEvent> = {}): ServerEvent => ({
  type: 'task.changed',
  projectId: P,
  taskId: T,
  ...extra,
});

describe('mergeTaskChanged', () => {
  it('keeps the latest status and the status before the first move', () => {
    expect(mergeTaskChanged(ev({ status: 'todo' }), ev({ status: 'in_progress', from: 'todo' }))).toEqual(
      ev({ status: 'in_progress', from: 'todo' }),
    );
    expect(
      mergeTaskChanged(ev({ status: 'in_progress', from: 'todo' }), ev({ status: 'done', from: 'in_progress' })),
    ).toEqual(ev({ status: 'done', from: 'todo' }));
    expect(mergeTaskChanged(ev({ status: 'in_progress', from: 'todo' }), ev({ status: 'in_progress' }))).toEqual(
      ev({ status: 'in_progress', from: 'todo' }),
    );
  });

  it('takes the later from when the earlier one already carried the new status', () => {
    expect(mergeTaskChanged(ev({ status: 'done' }), ev({ status: 'done', from: 'in_progress' }))).toEqual(
      ev({ status: 'done', from: 'in_progress' }),
    );
  });

  it('drops from when the task ends where it started', () => {
    expect(mergeTaskChanged(ev({ status: 'done', from: 'todo' }), ev({ status: 'todo', from: 'done' }))).toEqual(
      ev({ status: 'todo' }),
    );
  });

  it('is unknown (no status, no from) when either one is unknown', () => {
    expect(mergeTaskChanged(ev(), ev({ status: 'done', from: 'todo' }))).toEqual(ev());
    expect(mergeTaskChanged(ev({ status: 'done', from: 'todo' }), ev())).toEqual(ev());
  });
});

describe('task.changed status in services', () => {
  let svc: Services;
  let events: ServerEvent[];
  let sqlite: ReturnType<typeof openDb>['sqlite'];
  let db: ReturnType<typeof openDb>['db'];
  let bus: EventBus;

  beforeEach(() => {
    const opened = openDb(':memory:');
    sqlite = opened.sqlite;
    db = opened.db;
    bus = new EventBus();
    events = [];
    bus.subscribe((e) => events.push(e));
    svc = createServices(db, bus);
  });

  afterEach(() => sqlite.close());

  const taskChanged = () => events.filter((e) => e.type === 'task.changed');

  it('the context merges task.changed of one task queued in one transaction (first place kept)', () => {
    const ctx = createContext(db, bus);
    ctx.mutate(() => {
      ctx.emit(ev({ status: 'todo' }));
      ctx.emit({ type: 'agent.changed', projectId: P });
      ctx.emit(ev({ status: 'in_progress', from: 'todo' }));
      ctx.emit(ev({ taskId: 't2' }));
    });
    expect(events).toEqual([
      ev({ status: 'in_progress', from: 'todo' }),
      { type: 'agent.changed', projectId: P },
      ev({ taskId: 't2' }),
    ]);
  });

  it('emitTaskChanged reads the status from the row; none for a missing row', () => {
    const { project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const task = svc.tasks.create({ projectId: project.id, title: 'T', status: 'blocked' });
    events.length = 0;
    const ctx = createContext(db, bus);
    emitTaskChanged(ctx, project.id, task.id);
    emitTaskChanged(ctx, project.id, 'ghost');
    expect(events).toEqual([
      { type: 'task.changed', projectId: project.id, taskId: task.id, status: 'blocked' },
      { type: 'task.changed', projectId: project.id, taskId: 'ghost' },
    ]);
  });

  it('a subtask status change that promotes a todo parent sends one task.changed with from', () => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const task = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s1'] });
    events.length = 0;
    svc.subtasks.update(task.subtasks[0]!.id, { status: 'in_progress' }, { agentId: agent.id });
    expect(svc.tasks.mustGet(task.id).status).toBe('in_progress');
    expect(taskChanged()).toEqual([
      { type: 'task.changed', projectId: project.id, taskId: task.id, status: 'in_progress', from: 'todo' },
    ]);
  });

  it('pause / resume of an agent carries the status of each open task', () => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const a = svc.tasks.claim(svc.tasks.create({ projectId: project.id, title: 'A' }).id, agent.id);
    const b = svc.tasks.create({ projectId: project.id, title: 'B', agentId: agent.id, status: 'blocked' });
    svc.tasks.create({ projectId: project.id, title: 'D', agentId: agent.id, status: 'done' });
    events.length = 0;
    svc.agents.setPaused(agent.id, true, 'wait', undefined);
    expect(taskChanged()).toEqual(
      expect.arrayContaining([
        { type: 'task.changed', projectId: project.id, taskId: a.id, status: 'in_progress' },
        { type: 'task.changed', projectId: project.id, taskId: b.id, status: 'blocked' },
      ]),
    );
    expect(taskChanged()).toHaveLength(2);
  });

  it('questions, criteria and documents carry the task status', () => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const task = svc.tasks.create({ projectId: project.id, title: 'T', status: 'blocked' });
    const actor = { agentId: agent.id };
    const expected = { type: 'task.changed', projectId: project.id, taskId: task.id, status: 'blocked' };
    events.length = 0;
    svc.questions.ask(task.id, { question: 'ok?' }, actor);
    expect(taskChanged()).toEqual([expected]);
    events.length = 0;
    svc.criteria.add(task.id, { texts: ['works'] }, actor);
    expect(taskChanged()).toEqual([expected]);
    events.length = 0;
    svc.documents.attach(task.id, { name: 'spec.md', content: '# spec' }, actor);
    expect(taskChanged()).toEqual([expected]);
  });
});
