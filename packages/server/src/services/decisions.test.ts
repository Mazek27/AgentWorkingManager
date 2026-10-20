import {
  DECISION_LINE_MAX,
  DECISIONS_SHORT_MIN,
  decisionLine,
  PROJECT_NOTES_SHORT_MAX,
  RegisterAgentResultSchema,
  type ServerEvent,
  shortenNotesAndDecisions,
  shortenProjectNotes,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type RequestUser, registerAgentResult, runAsUser, type Services } from './index.js';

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

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  const task = svc.tasks.create({ projectId: project.id, title: 'Pick a DB' });
  events.length = 0;
  return { agent, project, task, actor: { agentId: agent.id } };
};

const propose = (projectId: string, title: string, extra: Record<string, unknown> = {}, actor?: { agentId: string }) =>
  svc.decisions.propose({ projectId, title, decision: `Decided: ${title}`, ...extra }, actor);

describe('shortenNotesAndDecisions', () => {
  /** `n` lines of exactly `len` chars. */
  const lines = (n: number, len = 100) => Array.from({ length: n }, (_, i) => `ADR-${n - i} `.padEnd(len, 'x'));

  it('no decisions: the notes short form is unchanged (shortenProjectNotes at the full budget)', () => {
    const notes = `${'a'.repeat(1400)}\n${'b'.repeat(400)}`;
    expect(shortenNotesAndDecisions(notes, [])).toEqual({ notes: shortenProjectNotes(notes), decisions: null });
    expect(shortenNotesAndDecisions(null, [])).toEqual({ notes: null, decisions: null });
    expect(shortenNotesAndDecisions('', [])).toEqual({ notes: null, decisions: null });
  });

  it('both fit: both whole', () => {
    const r = shortenNotesAndDecisions('Use pnpm.', ['ADR-2 b: two', 'ADR-1 a: one']);
    expect(r).toEqual({
      notes: { text: 'Use pnpm.', truncated: false },
      decisions: { text: 'ADR-2 b: two\nADR-1 a: one', truncated: false },
    });
  });

  it('long notes: decisions keep at least DECISIONS_SHORT_MIN, notes get the rest, total <= the limit', () => {
    const notes = 'n'.repeat(5000);
    const r = shortenNotesAndDecisions(notes, lines(20));
    // 4 whole lines of 100 chars + 3 newlines = 403 <= 500; a 5th would need 504.
    expect(r.decisions).toEqual({ text: lines(20).slice(0, 4).join('\n'), truncated: true });
    expect(r.notes).toEqual({ text: 'n'.repeat(PROJECT_NOTES_SHORT_MAX - 403), truncated: true });
    expect(r.notes!.text.length + r.decisions!.text.length).toBeLessThanOrEqual(PROJECT_NOTES_SHORT_MAX);
    expect(DECISIONS_SHORT_MIN).toBe(500);
  });

  it('short notes leave the decisions more room; few decisions leave the notes more room', () => {
    const r = shortenNotesAndDecisions('n'.repeat(300), lines(20));
    // 1200 chars left: 11 lines (1100 + 10) fit, a 12th would need 1211.
    expect(r.decisions!.text.split('\n')).toHaveLength(11);
    expect(r.notes).toEqual({ text: 'n'.repeat(300), truncated: false });
    const few = shortenNotesAndDecisions('n'.repeat(3000), ['ADR-1 a: one']);
    expect(few.decisions).toEqual({ text: 'ADR-1 a: one', truncated: false });
    expect(few.notes!.text).toHaveLength(PROJECT_NOTES_SHORT_MAX - 'ADR-1 a: one'.length);
  });

  it('decisionLine collapses whitespace and clips to DECISION_LINE_MAX', () => {
    expect(decisionLine({ number: 3, title: 'Use  SQLite', decision: 'WAL mode,\n\nno server' })).toBe(
      'ADR-3 Use SQLite: WAL mode, no server',
    );
    const long = decisionLine({ number: 1, title: 't', decision: 'd'.repeat(1000) });
    expect(long).toHaveLength(DECISION_LINE_MAX);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('decisions service', () => {
  it('propose numbers decisions per project, records decision.proposed on the task and emits decision.changed', () => {
    const { agent, project, task, actor } = setup();
    const other = svc.projects.create({ name: 'other' });
    const d1 = propose(project.id, 'SQLite', { taskId: task.id, context: 'One process', consequences: '' }, actor);
    const d2 = propose(project.id, 'Hono');
    const o1 = propose(other.id, 'Elsewhere');
    expect(d1).toMatchObject({
      number: 1,
      status: 'proposed',
      context: 'One process',
      consequences: null,
      taskId: task.id,
      taskTitle: 'Pick a DB',
      agentId: agent.id,
      agentName: 'alice',
      decidedAt: null,
      supersedesId: null,
      supersededById: null,
    });
    expect([d2.number, o1.number]).toEqual([2, 1]);
    expect(d2).toMatchObject({ agentId: null, agentName: null, taskId: null, taskTitle: null });
    expect(svc.activity.listForTask(task.id, 1)[0]).toMatchObject({
      type: 'decision.proposed',
      agentName: 'alice',
      payload: { decisionId: d1.id, number: 1, title: 'SQLite' },
    });
    expect(events).toContainEqual({ type: 'decision.changed', projectId: project.id });
  });

  it('renaming a task that has decisions emits decision.changed; other updates and tasks without decisions do not', () => {
    const { project, task } = setup();
    const free = svc.tasks.create({ projectId: project.id, title: 'No ADR' });
    propose(project.id, 'SQLite', { taskId: task.id });
    events.length = 0;
    svc.tasks.update(free.id, { title: 'Renamed free' });
    svc.tasks.update(task.id, { description: 'd' });
    expect(events.some((e) => e.type === 'decision.changed')).toBe(false);
    svc.tasks.update(task.id, { title: 'Renamed' });
    expect(events).toContainEqual({ type: 'decision.changed', projectId: project.id });
  });

  it('rejects an unknown, deleted or foreign task and an unknown project', () => {
    const { project, task } = setup();
    const other = svc.projects.create({ name: 'other' });
    const foreign = svc.tasks.create({ projectId: other.id, title: 'x' });
    expect(() => propose(project.id, 'a', { taskId: 'nope' })).toThrow(NotFoundError);
    expect(() => propose(project.id, 'a', { taskId: foreign.id })).toThrow(ConflictError);
    svc.tasks.delete(task.id);
    expect(() => propose(project.id, 'a', { taskId: task.id })).toThrow(/deleted; restore_task to undo/);
    expect(() => propose('nope', 'a')).toThrow(NotFoundError);
    expect(svc.decisions.list(project.id)).toEqual([]);
  });

  it('the human accepts or rejects a proposal once; decidedAt is set; other transitions conflict', () => {
    const { project } = setup();
    const a = propose(project.id, 'a');
    const b = propose(project.id, 'b');
    events.length = 0;
    const accepted = svc.decisions.update(a.id, { status: 'accepted' });
    expect(accepted).toMatchObject({ status: 'accepted' });
    expect(accepted.decidedAt).not.toBeNull();
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'decision.accepted',
      agentId: null,
      payload: { number: 1 },
    });
    expect(events).toContainEqual({ type: 'decision.changed', projectId: project.id });
    expect(svc.decisions.update(b.id, { status: 'rejected' })).toMatchObject({ status: 'rejected' });
    expect(() => svc.decisions.update(a.id, { status: 'rejected' })).toThrow(
      /ADR-1 is accepted; only a proposed decision/,
    );
    expect(() => svc.decisions.update(b.id, { status: 'accepted' })).toThrow(ConflictError);
    // The same status again is a no-op.
    const before = svc.activity.listForProject(project.id, 50).length;
    expect(svc.decisions.update(a.id, { status: 'accepted' }).status).toBe('accepted');
    expect(svc.activity.listForProject(project.id, 50)).toHaveLength(before);
    expect(() => svc.decisions.update('nope', { status: 'accepted' })).toThrow(NotFoundError);
  });

  it('accepting a proposal that supersedes an accepted decision marks that one superseded', () => {
    const { project, actor } = setup();
    const old = propose(project.id, 'npm');
    svc.decisions.update(old.id, { status: 'accepted' });
    const next = propose(project.id, 'pnpm', { supersedes: 1 }, actor);
    const rival = propose(project.id, 'yarn', { supersedes: 1 });
    expect(next).toMatchObject({ number: 2, supersedesId: old.id, supersedesNumber: 1, status: 'proposed' });
    expect(svc.decisions.get(old.id)).toMatchObject({ status: 'accepted', supersededById: null });
    svc.decisions.update(next.id, { status: 'accepted' });
    expect(svc.decisions.get(old.id)).toMatchObject({
      status: 'superseded',
      supersededById: next.id,
      supersededByNumber: 2,
    });
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'decision.superseded',
      payload: { decisionId: old.id, number: 1, byId: next.id, byNumber: 2 },
    });
    // The rival proposal can no longer supersede ADR-1; nothing changes.
    expect(() => svc.decisions.update(rival.id, { status: 'accepted' })).toThrow(
      /ADR-1 is superseded; only an accepted decision/,
    );
    expect(svc.decisions.get(rival.id)!.status).toBe('proposed');
    // Proposals may only name an accepted decision, by number.
    expect(() => propose(project.id, 'x', { supersedes: 1 })).toThrow(ConflictError);
    expect(() => propose(project.id, 'x', { supersedes: 99 })).toThrow('Decision not found: ADR-99');
  });

  it('REST create may record a decision accepted right away, superseding at once', () => {
    const { project } = setup();
    const old = svc.decisions.create(project.id, { title: 'A', decision: 'a', status: 'accepted' });
    expect(old).toMatchObject({ number: 1, status: 'accepted' });
    expect(old.decidedAt).toBe(old.createdAt);
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'decision.accepted',
      payload: { created: true },
    });
    const next = svc.decisions.create(project.id, {
      title: 'B',
      decision: 'b',
      status: 'accepted',
      supersedesId: old.id,
    });
    expect(svc.decisions.get(old.id)).toMatchObject({ status: 'superseded', supersededByNumber: next.number });
    expect(() => svc.decisions.create(project.id, { title: 'C', decision: 'c', supersedesId: 'nope' })).toThrow(
      NotFoundError,
    );
    expect(svc.decisions.create(project.id, { title: 'D', decision: 'd' }).status).toBe('proposed');
  });

  it('text edits record decision.updated with the field names; a no-op writes nothing', () => {
    const { project, task } = setup();
    const d = propose(project.id, 'a', { context: 'ctx' });
    events.length = 0;
    const edited = svc.decisions.update(d.id, { title: 'b', context: '', taskId: task.id, decision: d.decision });
    expect(edited).toMatchObject({ title: 'b', context: null, taskId: task.id, status: 'proposed' });
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'decision.updated',
      taskId: task.id,
      payload: { number: 1, title: 'b', changed: ['title', 'context', 'taskId'] },
    });
    events.length = 0;
    const count = svc.activity.listForProject(project.id, 50).length;
    svc.decisions.update(d.id, { title: 'b', context: null });
    expect(svc.activity.listForProject(project.id, 50)).toHaveLength(count);
    expect(events).toEqual([]);
  });

  it('an accepted decision is locked: content edits conflict, a no-op and the supersede flow still work', () => {
    const { project, task } = setup();
    const d = propose(project.id, 'a');
    svc.decisions.update(d.id, { status: 'accepted', title: 'a2' });
    for (const patch of [
      { title: 'x' },
      { context: 'c' },
      { decision: 'y' },
      { consequences: 'z' },
      { taskId: task.id },
    ]) {
      expect(() => svc.decisions.update(d.id, patch)).toThrow(/ADR-1 is accepted; supersede it to change/);
    }
    expect(() => svc.decisions.update(d.id, { title: 'x' })).toThrow(ConflictError);
    expect(svc.decisions.update(d.id, { title: 'a2' })).toMatchObject({ title: 'a2', status: 'accepted' });
    const next = propose(project.id, 'b', { supersedes: 1 });
    svc.decisions.update(next.id, { status: 'accepted' });
    expect(svc.decisions.get(d.id)).toMatchObject({ status: 'superseded' });
  });

  it('list orders by number and filters by status and task', () => {
    const { project, task } = setup();
    const a = propose(project.id, 'a', { taskId: task.id });
    propose(project.id, 'b');
    svc.decisions.update(a.id, { status: 'accepted' });
    expect(svc.decisions.list(project.id).map((d) => d.number)).toEqual([1, 2]);
    expect(svc.decisions.list(project.id, { status: 'accepted' }).map((d) => d.title)).toEqual(['a']);
    expect(svc.decisions.list(project.id, { taskId: task.id }).map((d) => d.title)).toEqual(['a']);
    expect(() => svc.decisions.list('nope')).toThrow(NotFoundError);
  });

  it('purging the task keeps the decision and clears its task link', () => {
    const { project, task } = setup();
    const d = propose(project.id, 'a', { taskId: task.id });
    svc.tasks.delete(task.id);
    expect(svc.decisions.get(d.id)).toMatchObject({ taskId: task.id });
    svc.trash.purge({ projectId: project.id });
    expect(svc.decisions.get(d.id)).toMatchObject({ taskId: null, taskTitle: null });
  });

  it('register_agent returns accepted decisions newest first next to the notes, sharing the short-form budget', () => {
    const { project } = setup();
    const register = () =>
      RegisterAgentResultSchema.parse(registerAgentResult(svc.agents.register({ name: 'bob', project: 'demo' })));
    expect(register().decisions).toBeNull();
    const a = propose(project.id, 'Use SQLite');
    propose(project.id, 'Use Hono');
    expect(register().decisions).toBeNull(); // proposals are not shown
    svc.decisions.update(a.id, { status: 'accepted' });
    const c = svc.decisions.create(project.id, { title: 'Use zod', decision: 'v4 everywhere', status: 'accepted' });
    expect(register().decisions).toEqual({
      text: 'ADR-3 Use zod: v4 everywhere\nADR-1 Use SQLite: Decided: Use SQLite',
      truncated: false,
      count: 2,
    });
    svc.projects.setNotes(project.id, { text: 'x'.repeat(5000) });
    const r = register();
    expect(r.projectNotes!.truncated).toBe(true);
    expect(r.projectNotes!.text.length + r.decisions!.text.length).toBeLessThanOrEqual(PROJECT_NOTES_SHORT_MAX);
    expect(r.decisions!.truncated).toBe(false);
    void c;
  });

  describe('votes', () => {
    const olga: RequestUser = { id: 'u-olga', name: 'Olga', role: 'member' };

    it('counts per decision, mine per voter (agent / named user / anonymous UI), changing a vote moves the count', () => {
      const { project, actor } = setup();
      const bob = { agentId: svc.agents.register({ name: 'bob', project: 'demo' }).agent.id };
      const d = propose(project.id, 'SQLite');
      const other = propose(project.id, 'Hono');
      expect(d.votes).toEqual({ for: 0, against: 0, mine: null });

      svc.decisions.setVote(d.id, 'for', actor);
      svc.decisions.setVote(d.id, 'against', bob);
      runAsUser(olga, () => svc.decisions.setVote(d.id, 'for'));
      svc.decisions.setVote(d.id, 'for'); // anonymous UI owner
      expect(svc.decisions.get(d.id)!.votes).toEqual({ for: 3, against: 1, mine: 'for' }); // mine = anonymous owner
      expect(svc.decisions.get(d.id, actor)!.votes.mine).toBe('for');
      expect(svc.decisions.get(d.id, bob)!.votes.mine).toBe('against');
      expect(runAsUser(olga, () => svc.decisions.mustGet(d.id).votes.mine)).toBe('for');
      const listed = svc.decisions.list(project.id, {}, bob);
      expect(listed.map((x) => x.votes)).toEqual([
        { for: 3, against: 1, mine: 'against' },
        { for: 0, against: 0, mine: null },
      ]);
      expect(svc.decisions.get(other.id)!.votes).toEqual({ for: 0, against: 0, mine: null });

      const changed = svc.decisions.setVote(d.id, 'against', actor);
      expect(changed.votes).toEqual({ for: 2, against: 2, mine: 'against' });
    });

    it('records decision.voted on the decision task and emits decision.changed; the same vote again writes nothing', () => {
      const { agent, project, task, actor } = setup();
      const d = propose(project.id, 'SQLite', { taskId: task.id });
      events.length = 0;
      svc.decisions.setVote(d.id, 'for', actor);
      expect(events).toContainEqual({ type: 'decision.changed', projectId: project.id });
      expect(svc.activity.listForTask(task.id, 1)[0]).toMatchObject({
        type: 'decision.voted',
        agentName: 'alice',
        payload: { decisionId: d.id, number: 1, title: 'SQLite', vote: 'for', previous: null },
      });
      events.length = 0;
      const before = svc.activity.listForTask(task.id, 50).length;
      svc.decisions.setVote(d.id, 'for', actor);
      expect(events).toEqual([]);
      expect(svc.activity.listForTask(task.id, 50)).toHaveLength(before);
      svc.decisions.setVote(d.id, 'against', actor);
      expect(svc.activity.listForTask(task.id, 1)[0]).toMatchObject({ payload: { vote: 'against', previous: 'for' } });
      void agent;
    });

    it('clearVote withdraws the vote; withdrawing a missing vote is a no-op', () => {
      const { project, task, actor } = setup();
      const d = propose(project.id, 'SQLite', { taskId: task.id });
      events.length = 0;
      expect(svc.decisions.clearVote(d.id, actor).votes).toEqual({ for: 0, against: 0, mine: null });
      expect(events).toEqual([]);
      svc.decisions.setVote(d.id, 'for', actor);
      const r = svc.decisions.clearVote(d.id, actor);
      expect(r.votes).toEqual({ for: 0, against: 0, mine: null });
      expect(svc.activity.listForTask(task.id, 1)[0]).toMatchObject({
        type: 'decision.voted',
        payload: { vote: null, previous: 'for' },
      });
    });

    it('409 on a decided decision (tally kept), 404 on an unknown one', () => {
      const { project, actor } = setup();
      const a = propose(project.id, 'a');
      const b = propose(project.id, 'b');
      svc.decisions.setVote(a.id, 'for', actor);
      svc.decisions.update(a.id, { status: 'accepted' });
      svc.decisions.update(b.id, { status: 'rejected' });
      expect(() => svc.decisions.setVote(a.id, 'against', actor)).toThrow(ConflictError);
      expect(() => svc.decisions.setVote(a.id, 'against', actor)).toThrow(
        'ADR-1 is accepted; only a proposed decision can be voted on',
      );
      expect(() => svc.decisions.setVote(b.id, 'for', actor)).toThrow(
        'ADR-2 is rejected; only a proposed decision can be voted on',
      );
      expect(() => svc.decisions.clearVote(a.id, actor)).toThrow(ConflictError);
      expect(svc.decisions.get(a.id, actor)!.votes).toEqual({ for: 1, against: 0, mine: 'for' });
      expect(() => svc.decisions.setVote('nope', 'for', actor)).toThrow(NotFoundError);
      expect(() => svc.decisions.clearVote('nope', actor)).toThrow(NotFoundError);
    });

    it('votersOf lists voters oldest first; idByNumber resolves ADR numbers per project', () => {
      const { project, actor } = setup();
      const d = propose(project.id, 'SQLite');
      svc.decisions.setVote(d.id, 'for', actor);
      runAsUser(olga, () => svc.decisions.setVote(d.id, 'against'));
      expect(svc.decisions.votersOf(d.id).map((v) => [v.voterKind, v.voterName, v.vote])).toEqual([
        ['agent', 'alice', 'for'],
        ['user', 'Olga', 'against'],
      ]);
      expect(() => svc.decisions.votersOf('nope')).toThrow(NotFoundError);
      expect(svc.decisions.idByNumber(project.id, 1)).toBe(d.id);
      expect(() => svc.decisions.idByNumber(project.id, 9)).toThrow('Decision not found: ADR-9');
    });

    it('votes are removed with the decision (FK cascade)', () => {
      const { project, actor } = setup();
      const d = propose(project.id, 'SQLite');
      svc.decisions.setVote(d.id, 'for', actor);
      sqlite.prepare('DELETE FROM decisions WHERE id = ?').run(d.id);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM decision_votes').get()).toEqual({ n: 0 });
    });
  });
});
