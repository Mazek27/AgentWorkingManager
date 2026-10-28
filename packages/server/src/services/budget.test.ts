import { UpdateProjectInput, UpdateTaskInput } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus());
});

afterEach(() => sqlite.close());

describe('budgetUsd (CONTRACT "Budgets")', () => {
  it('is null by default on a project and a task', () => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const task = svc.tasks.create({ projectId: project.id, title: 'T' }, { agentId: agent.id });
    expect(svc.projects.mustGet(project.id).budgetUsd ?? null).toBeNull();
    expect(svc.tasks.mustGet(task.id).budgetUsd ?? null).toBeNull();
  });

  it('sets and clears the project default', () => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const set = svc.projects.update(project.id, { budgetUsd: 12.5 }, { agentId: agent.id });
    expect(set.budgetUsd).toBe(12.5);
    expect(svc.projects.mustGet(project.id).budgetUsd).toBe(12.5);
    expect(svc.projects.update(project.id, { budgetUsd: 12.5 }, { agentId: agent.id }).budgetUsd).toBe(12.5);
    expect(svc.projects.update(project.id, { budgetUsd: null }, { agentId: agent.id }).budgetUsd).toBeNull();
    expect(svc.projects.mustGet(project.id).budgetUsd).toBeNull();
  });

  it('sets, overrides and clears a task budget; create accepts it', () => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const actor = { agentId: agent.id };
    const task = svc.tasks.create({ projectId: project.id, title: 'T', budgetUsd: 3 }, actor);
    expect(svc.tasks.mustGet(task.id).budgetUsd).toBe(3);
    svc.tasks.update(task.id, { budgetUsd: 7.25 }, actor);
    expect(svc.tasks.mustGet(task.id).budgetUsd).toBe(7.25);
    svc.tasks.update(task.id, { budgetUsd: null }, actor);
    expect(svc.tasks.mustGet(task.id).budgetUsd).toBeNull();
  });

  it('rejects zero, negative and non-finite budgets', () => {
    for (const v of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(UpdateTaskInput.safeParse({ budgetUsd: v }).success).toBe(false);
      expect(UpdateProjectInput.safeParse({ budgetUsd: v }).success).toBe(false);
    }
    expect(UpdateTaskInput.safeParse({ budgetUsd: null }).success).toBe(true);
  });
});
