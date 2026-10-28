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

describe('budget evaluation (CONTRACT "Budgets")', () => {
  // claude-opus-4-5: $5 / 1M input tokens, so 100k input tokens = $0.50.
  const effort = (inputTokens: number) => ({ seconds: 60, inputTokens, model: 'claude-opus-4-5' });

  const setup = (opts: { project?: number; task?: number } = {}) => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const actor = { agentId: agent.id };
    if (opts.project !== undefined) svc.projects.update(project.id, { budgetUsd: opts.project }, actor);
    const task = svc.tasks.create(
      {
        projectId: project.id,
        title: 'T',
        subtasks: [{ title: 'a' }, { title: 'b' }, { title: 'c' }],
        ...(opts.task !== undefined ? { budgetUsd: opts.task } : {}),
      },
      actor,
    );
    const subs = svc.tasks.mustGet(task.id).subtasks.map((s) => s.id);
    return { agent, project, actor, taskId: task.id, subs };
  };
  const warned = (taskId: string) =>
    svc.activity.listForTask(taskId, 500).filter((a) => a.type === 'task.budget_warned');
  const budgetNotes = (taskId: string) =>
    svc.tasks.mustGet(taskId).noteEntries.filter((n) => n.body.startsWith('budget: '));

  it('no budget: no budget block, no warning', () => {
    const { actor, taskId, subs } = setup();
    svc.subtasks.update(subs[0]!, { effort: effort(10_000_000) }, actor);
    expect(svc.tasks.mustGet(taskId).budget).toBeUndefined();
    expect(svc.tasks.budgetOf(taskId)).toBeNull();
    expect(warned(taskId)).toHaveLength(0);
    expect(budgetNotes(taskId)).toHaveLength(0);
  });

  it('the project default applies; the task override wins', () => {
    const a = setup({ project: 10 });
    svc.subtasks.update(a.subs[0]!, { effort: effort(100_000) }, a.actor);
    expect(svc.tasks.mustGet(a.taskId).budget).toEqual({ limit: 10, spent: 0.5, pct: 5 });
    svc.tasks.update(a.taskId, { budgetUsd: 2 }, a.actor);
    expect(svc.tasks.mustGet(a.taskId).budget).toEqual({ limit: 2, spent: 0.5, pct: 25 });
    expect(svc.tasks.budgetOf(a.taskId)).toEqual({ limit: 2, spent: 0.5, pct: 25 });
  });

  it('crossing 80% warns once: one note and one activity row, further updates add none', () => {
    const { actor, taskId, subs } = setup({ task: 5 });
    svc.subtasks.update(subs[0]!, { effort: effort(700_000) }, actor); // $3.50 = 70%
    expect(warned(taskId)).toHaveLength(0);
    svc.subtasks.update(subs[1]!, { effort: effort(120_000) }, actor); // $4.10 = 82%
    svc.subtasks.update(subs[1]!, { effort: effort(130_000) }, actor); // $4.15 = 83%
    svc.subtasks.update(subs[2]!, { effort: effort(10_000) }, actor); // $4.20 = 84%
    const rows = warned(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toEqual({ pct: 82, spentUsd: 4.1, budgetUsd: 5, threshold: 80 });
    const notes = budgetNotes(taskId);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toBe('budget: 82% of $5.00 used ($4.10 spent, 80% threshold reached)');
    expect(notes[0]!.subtaskId ?? null).toBeNull();
  });

  it('a jump past 100% writes both thresholds, 80 first; raising the budget never re-emits', () => {
    const { actor, taskId, subs } = setup({ project: 1 });
    svc.subtasks.update(subs[0]!, { effort: effort(300_000) }, actor); // $1.50 = 150%
    // listForTask is newest first.
    expect(warned(taskId).map((r) => r.payload.threshold)).toEqual([100, 80]);
    expect(budgetNotes(taskId).map((n) => n.body)).toEqual([
      'budget: 150% of $1.00 used ($1.50 spent, 80% threshold reached)',
      'budget: 150% of $1.00 used ($1.50 spent, 100% threshold reached)',
    ]);
    svc.tasks.update(taskId, { budgetUsd: 100 }, actor);
    svc.subtasks.update(subs[1]!, { effort: effort(100_000) }, actor);
    svc.tasks.update(taskId, { budgetUsd: 1 }, actor);
    svc.subtasks.update(subs[2]!, { effort: effort(100_000) }, actor);
    expect(warned(taskId)).toHaveLength(2);
    expect(budgetNotes(taskId)).toHaveLength(2);
  });

  it('never asks a question, pauses the agent or changes the task status', () => {
    const { agent, actor, taskId, subs } = setup({ task: 1 });
    const before = svc.tasks.mustGet(taskId).status;
    svc.subtasks.update(subs[0]!, { effort: effort(1_000_000) }, actor);
    const detail = svc.tasks.mustGet(taskId);
    expect(detail.status).toBe(before);
    expect(detail.questions).toHaveLength(0);
    const types = svc.activity.listForTask(taskId, 500).map((a) => a.type);
    expect(types).not.toContain('question.asked');
    expect(types).not.toContain('task.status_changed');
    expect(types).not.toContain('agent.paused');
    expect(sqlite.prepare("SELECT count(*) AS n FROM activity WHERE type = 'agent.paused'").get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT count(*) AS n FROM questions').get()).toEqual({ n: 0 });
    expect(agent.id).toBeTruthy();
  });
});
