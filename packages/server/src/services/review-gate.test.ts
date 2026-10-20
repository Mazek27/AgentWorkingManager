// Review gate (CONTRACT "Review gate"): the optional `in_review` status a human approves.

import { isTaskClaimableBy, type ServerEvent, SyncSubtasksInput, UpdateSubtaskInput } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => sqlite.close());

const MCP = { via: 'mcp' } as const;

/** A project (gate on unless `gate: false`) with a DoD, an agent and a task that agent works on. */
function setup({ gate = true, dod = ['Tests pass', 'Docs updated'] }: { gate?: boolean; dod?: string[] } = {}) {
  const reg = svc.agents.register({ name: 'alice', project: 'demo' });
  let project = svc.projects.update(reg.project.id, { definitionOfDone: dod });
  if (gate) project = svc.projects.update(project.id, { reviewRequired: true });
  const agent = { agentId: reg.agent.id };
  const task = svc.tasks.create({ projectId: project.id, title: 'Fix login', agentId: reg.agent.id });
  svc.tasks.claim(task.id, reg.agent.id);
  return { project, agentId: reg.agent.id, agent, task, dod: project.definitionOfDone };
}

const types = (taskId: string) =>
  svc.tasks
    .activity(taskId, { limit: 50 })
    .map((a) => a.type)
    .reverse();

describe('review gate: project switch', () => {
  it('is off by default and toggled over projects.update (project.updated reviewRequired)', () => {
    const p = svc.projects.create({ name: 'demo' });
    expect(p.reviewRequired).toBe(false);
    const on = svc.projects.update(p.id, { reviewRequired: true });
    expect(on.reviewRequired).toBe(true);
    expect(svc.projects.update(p.id, { reviewRequired: true }).updatedAt).toBe(on.updatedAt);
    const acts = svc.activity.listForProject(p.id, 10);
    expect(acts.filter((a) => a.type === 'project.updated').map((a) => a.payload)).toEqual([
      { changed: ['reviewRequired'] },
    ]);
    expect(svc.agents.register({ name: 'bob', project: 'demo' }).project.reviewRequired).toBe(true);
  });
});

describe('review gate off', () => {
  it('rejects in_review everywhere and keeps agent done as before', () => {
    const { project, agent, task } = setup({ gate: false });
    const offMsg = /no review gate/;
    expect(() => svc.tasks.update(task.id, { status: 'in_review' }, agent)).toThrow(offMsg);
    expect(() => svc.tasks.update(task.id, { status: 'in_review' })).toThrow(ConflictError);
    expect(() => svc.tasks.move(task.id, { status: 'in_review' })).toThrow(offMsg);
    expect(() => svc.tasks.create({ projectId: project.id, title: 'x', status: 'in_review' })).toThrow(offMsg);
    expect(() => svc.tasks.createMany({ projectId: project.id, tasks: [{ title: 'x', status: 'in_review' }] })).toThrow(
      offMsg,
    );
    const done = svc.tasks.update(task.id, { status: 'done' }, MCP);
    expect(done.status).toBe('done');
  });

  it('keeps the original dodConfirmed message', () => {
    const { agent, task, dod } = setup({ gate: false });
    expect(() => svc.tasks.update(task.id, { dodConfirmed: [dod[0]!.id] }, agent)).toThrow(
      /^dodConfirmed only applies when the task is or becomes done$/,
    );
  });
});

describe('review gate on: agents', () => {
  it('rejects done from an agent (MCP without agentId too) on update, move and create', () => {
    const { project, agent, agentId, task } = setup();
    const msg = /requires review: finish with status "in_review"/;
    expect(() => svc.tasks.update(task.id, { status: 'done' }, agent)).toThrow(msg);
    expect(() => svc.tasks.update(task.id, { status: 'done' }, MCP)).toThrow(msg);
    expect(() => svc.tasks.move(task.id, { status: 'done' }, agent)).toThrow(msg);
    expect(() => svc.tasks.create({ projectId: project.id, title: 'x', status: 'done', agentId }, agent)).toThrow(msg);
    expect(() =>
      svc.tasks.createMany({ projectId: project.id, agentId, tasks: [{ title: 'x', status: 'done' }] }, agent),
    ).toThrow(msg);
    expect(svc.tasks.mustGet(task.id).status).toBe('in_progress');
  });

  it('finishes with in_review + summary + dodConfirmed: snapshot, handoff, still assigned', () => {
    const { agent, agentId, task, dod } = setup();
    const r = svc.tasks.update(
      task.id,
      {
        status: 'in_review',
        summary: { changed: 'Fixed it', files: ['a.ts'], remaining: '' },
        dodConfirmed: [dod[0]!.id],
      },
      agent,
    );
    expect(r.status).toBe('in_review');
    expect(r.assignedAgentId).toBe(agentId);
    expect(r.summary?.changed).toBe('Fixed it');
    expect(r.dodCheck?.items.map((i) => i.confirmed)).toEqual([true, false]);
    const changed = svc.tasks.activity(task.id, { limit: 10 }).find((a) => a.type === 'task.status_changed');
    expect(changed?.payload).toEqual({ from: 'in_progress', to: 'in_review', dod: { confirmed: 1, total: 2 } });
    // dodConfirmed on a task in review replaces the confirmed set; the message names in_review.
    expect(
      svc.tasks.update(task.id, { dodConfirmed: [dod[1]!.id] }, agent).dodCheck?.items.map((i) => i.confirmed),
    ).toEqual([false, true]);
    const back = svc.tasks.update(task.id, { status: 'in_progress' }, agent);
    expect(back.dodCheck).toBeNull();
    expect(() => svc.tasks.update(task.id, { dodConfirmed: [dod[0]!.id] }, agent)).toThrow(
      'dodConfirmed only applies when the task is or becomes done or in_review',
    );
  });

  it('is not claimable, not orphaned and not counted in otherOpenCount', () => {
    const { project, agent, agentId, task } = setup();
    svc.tasks.update(task.id, { status: 'in_review' }, agent);
    const bob = svc.agents.register({ name: 'bob', project: 'demo' });
    expect(bob.claimableTasks.map((t) => t.id)).not.toContain(task.id);
    expect(bob.otherOpenCount).toBe(0);
    expect(svc.agents.register({ name: 'alice', project: 'demo' }).claimableTasks).toEqual([]);
    expect(() => svc.tasks.claim(task.id, bob.agent.id)).toThrow(/in review/);
    expect(() => svc.tasks.claim(task.id, agentId)).toThrow(/in review/);
    const listed = svc.tasks.list(project.id)[0]!;
    expect(isTaskClaimableBy(listed, bob.agent.id)).toBe(false);

    // The agent goes stale: its task in review is not orphaned and gets no task.orphaned row.
    sqlite
      .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 3_600_000).toISOString(), agentId);
    const swept = svc.agents.sweepStale(15 * 60_000);
    expect(swept.agentIds).toEqual([agentId]);
    expect(swept.taskIds).toEqual([]);
    expect(svc.tasks.mustGet(task.id).orphaned).toBe(false);
    expect(svc.tasks.page(project.id, { limit: 50, orphaned: true }).total).toBe(0);
    expect(svc.tasks.index(project.id).counts).toMatchObject({ in_review: 1, in_progress: 0, orphaned: 0, all: 1 });
  });

  it('keeps dependents waiting until the task is approved', () => {
    const { project, agent, task } = setup();
    const next = svc.tasks.create({ projectId: project.id, title: 'next', blockedBy: [task.id] });
    svc.tasks.update(task.id, { status: 'in_review' }, agent);
    expect(svc.tasks.mustGet(next.id).isReady).toBe(false);
    svc.tasks.update(task.id, { status: 'done' });
    expect(svc.tasks.mustGet(next.id).isReady).toBe(true);
  });

  it('subtasks never take in_review', () => {
    expect(UpdateSubtaskInput.safeParse({ status: 'in_review' }).success).toBe(false);
    expect(SyncSubtasksInput.safeParse({ items: [{ title: 'a', status: 'in_review' }] }).success).toBe(false);
  });
});

describe('review gate on: the human', () => {
  it("approves with done: the agent's DoD confirmations carry over unless dodConfirmed is given", () => {
    const { agent, task, dod } = setup();
    svc.tasks.update(task.id, { status: 'in_review', dodConfirmed: [dod[0]!.id] }, agent);
    const done = svc.tasks.update(task.id, { status: 'done' });
    expect(done.status).toBe('done');
    expect(done.dodCheck?.items.map((i) => i.confirmed)).toEqual([true, false]);

    const t2 = svc.tasks.create({ projectId: done.projectId, title: 'two' });
    svc.tasks.update(t2.id, { status: 'in_review', dodConfirmed: [dod[0]!.id] }, agent);
    const approved = svc.tasks.update(t2.id, { status: 'done', dodConfirmed: [dod[0]!.id, dod[1]!.id] });
    expect(approved.dodCheck?.items.map((i) => i.confirmed)).toEqual([true, true]);
    const row = svc.tasks.activity(t2.id, { limit: 10 }).find((a) => a.type === 'task.status_changed');
    expect(row?.payload).toEqual({ from: 'in_review', to: 'done', dod: { confirmed: 2, total: 2 } });
  });

  it('may set done directly and move tasks into in_review', () => {
    const { project, task } = setup();
    expect(svc.tasks.move(task.id, { status: 'in_review' }).status).toBe('in_review');
    expect(svc.tasks.update(task.id, { status: 'done' }).status).toBe('done');
    expect(svc.tasks.create({ projectId: project.id, title: 'x', status: 'done' }).status).toBe('done');
  });

  it('sends a task back: in_progress, note entry, task comment, direct message to the assignee, task.returned', () => {
    const { project, agent, agentId, task, dod } = setup();
    svc.tasks.update(task.id, { status: 'in_review', dodConfirmed: [dod[0]!.id] }, agent);
    events.length = 0;
    const r = svc.tasks.returnFromReview(task.id, { comment: 'Tests are missing for the `logout` path.' });
    expect(r.status).toBe('in_progress');
    expect(r.assignedAgentId).toBe(agentId);
    expect(r.dodCheck).toBeNull();
    expect(r.noteEntries.at(-1)).toMatchObject({
      agentId: null,
      body: '**Sent back from review:** Tests are missing for the `logout` path.',
    });
    expect(r.commentsTotal).toBe(1);
    expect(r.comments.at(-1)).toMatchObject({
      agentId: null,
      body: '**Sent back from review:** Tests are missing for the `logout` path.',
    });
    const msgs = svc.messages.listForProject(project.id);
    expect(msgs[0]).toMatchObject({ fromAgentId: null, toAgentId: agentId });
    expect(msgs[0]!.text).toBe(
      `Task #${task.id} "Fix login" was sent back from review: Tests are missing for the \`logout\` path.`,
    );
    expect(svc.messages.unreadCount(agentId)).toBe(1);
    // message.posted rows have no taskId, so the task's activity ends with these four.
    expect(types(task.id).slice(-4)).toEqual(['task.status_changed', 'note.added', 'comment.added', 'task.returned']);
    const returned = svc.tasks.activity(task.id, { limit: 10 }).find((a) => a.type === 'task.returned');
    expect(returned).toMatchObject({ agentId: null });
    expect(returned?.payload).toEqual({
      comment: 'Tests are missing for the `logout` path.',
      toAgentId: agentId,
      entryId: r.noteEntries.at(-1)!.id,
      commentId: r.comments.at(-1)!.id,
      messageId: msgs[0]!.id,
    });
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['task.changed', 'comment.changed', 'message.changed', 'activity.added']),
    );
  });

  it('send back: only a human, only a task in review; an unassigned task gets no message', () => {
    const { project, agent, task } = setup();
    expect(() => svc.tasks.returnFromReview(task.id, { comment: 'x' })).toThrow(
      'Task is not in review (status: in_progress)',
    );
    svc.tasks.update(task.id, { status: 'in_review' }, agent);
    expect(() => svc.tasks.returnFromReview(task.id, { comment: 'x' }, agent)).toThrow(
      'Only a human can send a task back from review',
    );
    svc.tasks.update(task.id, { assignedAgentId: null });
    const r = svc.tasks.returnFromReview(task.id, { comment: 'again' });
    expect(r.status).toBe('in_progress');
    expect(svc.messages.listForProject(project.id)).toEqual([]);
    const returned = svc.tasks.activity(task.id, { limit: 10 }).find((a) => a.type === 'task.returned');
    expect(returned?.payload).toMatchObject({ toAgentId: null, messageId: null });
  });
});

describe('review gate: counts and overview', () => {
  it('counts in_review per project, milestone and index, and lists it on the overview', () => {
    const { project, agent, task } = setup();
    svc.milestones.create(project.id, { name: 'v1' });
    svc.tasks.update(task.id, { status: 'in_review', milestone: 'v1' }, agent);
    expect(svc.projects.list().find((p) => p.id === project.id)?.taskCounts).toEqual({
      total: 1,
      todo: 0,
      in_progress: 0,
      in_review: 1,
      done: 0,
      blocked: 0,
    });
    expect(svc.milestones.list(project.id)[0]?.taskCounts).toMatchObject({ total: 1, in_review: 1 });
    const ov = svc.overview.get();
    expect(ov.tasks.map((t) => [t.id, t.status])).toEqual([[task.id, 'in_review']]);
  });
});
