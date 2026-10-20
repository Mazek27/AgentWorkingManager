import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreateWebhookInput, type ServerEvent, TimeTravelBoardSchema } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Db, openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { type BoardState, loadBoardState, planRestore, type UndoRow, undoActivity } from './time-travel.js';

// Time travel (CONTRACT "Time travel"): the hard invariant is that the board reconstructed at any past moment equals
// the database as it was at that moment, for a history built through the regular services.

let dir: string;
let sqlite: ReturnType<typeof openDb>['sqlite'];
let db: Db;
let svc: Services;
let events: ServerEvent[];
let clock: number;

const T0 = Date.parse('2026-05-01T10:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
/** Advances the fake clock by one second, so every step gets its own timestamps. */
const tick = () => {
  clock += 1000;
  vi.setSystemTime(clock);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock = T0;
  vi.setSystemTime(clock);
  dir = mkdtempSync(join(tmpdir(), 'awm-tt-'));
  const opened = openDb(join(dir, 'awm.db'));
  sqlite = opened.sqlite;
  db = opened.db;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(db, bus);
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A BoardState as plain sorted data, for `toEqual`. */
function plain(state: BoardState) {
  return [...state.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ subtasks, unknown, ...t }) => ({
      ...t,
      unknown: [...unknown].sort(),
      subtasks: [...subtasks.values()]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(({ unknown: u, ...s }) => ({ ...s, unknown: [...u].sort() })),
    }));
}

/**
 * A varied history through the services; `checkpoint()` after each step records the moment and the database state.
 * Returns the checkpoints (oldest first) and the ids it made.
 */
function buildHistory() {
  const checkpoints: { at: string; state: ReturnType<typeof plain>; label: string }[] = [];
  const checkpoint = (label: string) => {
    checkpoints.push({ at: iso(clock), state: plain(loadBoardState(db, projectId)), label });
    tick();
  };

  const { agent: alice, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  const projectId = project.id;
  const bob = svc.agents.register({ name: 'bob', project: 'demo' }).agent;
  const m1 = svc.milestones.create(projectId, { name: 'v1' });
  const m2 = svc.milestones.create(projectId, { name: 'v2' });
  // Labels (CONTRACT "Labels"): `tmp` is put on tasks late and deleted, detaching them (`label.deleted` undo data).
  const [bug, ui, tmp] = ['bug', 'ui', 'tmp'].map((name) => svc.labels.create(projectId, { name }));
  checkpoint('empty project');

  const a = svc.tasks.create({
    projectId,
    title: 'A',
    description: 'first',
    subtasks: ['a1', 'a2', 'a3'],
    milestone: 'v1',
    labels: ['bug'],
  });
  checkpoint('create A');
  const b = svc.tasks.create({ projectId, title: 'B', status: 'in_progress', agentId: alice.id, priority: 'p1' });
  const c = svc.tasks.create({ projectId, title: 'C', blockedBy: [a.id] });
  checkpoint('create B, C');

  svc.tasks.update(
    a.id,
    { title: 'A2', description: null, notes: 'note 1', milestoneId: m2.id, priority: 'p0', labels: ['ui', 'bug'] },
    { agentId: alice.id },
  );
  checkpoint('update A fields');
  svc.tasks.update(a.id, { notes: 'note 2', assignedAgentId: bob.id });
  svc.tasks.update(b.id, { status: 'blocked' });
  checkpoint('notes, assignee, status');

  const [s1, s2, s3] = svc.tasks.mustGet(a.id).subtasks;
  svc.subtasks.update(s1!.id, { status: 'done', title: 'a1 done', notes: 'sub note' });
  svc.subtasks.move(s3!.id, { beforeId: s1!.id });
  checkpoint('subtask update + move');
  svc.subtasks.delete(s2!.id);
  svc.subtasks.add(c.id, { titles: ['c1', 'c2'] });
  checkpoint('subtask delete + add');

  svc.tasks.move(c.id, { beforeId: a.id });
  checkpoint('move C first');
  svc.tasks.move(a.id, { status: 'done' });
  svc.tasks.update(a.id, { archived: true });
  checkpoint('A done + archived');

  svc.tasks.addLinks(b.id, { files: ['src/x.ts'], commits: ['abcdef1'] });
  svc.tasks.update(b.id, { files: ['src/y.ts', 'src/x.ts'] });
  svc.subtasks.update(s1!.id, { commits: ['1234567'] });
  checkpoint('links');

  // Effort is measurement metadata, not tracked state: its subtask.updated rows must not disturb the undo.
  svc.subtasks.update(s1!.id, { effort: { seconds: 42, inputTokens: 10 } }, { agentId: alice.id });
  svc.subtasks.update(s3!.id, { effort: { seconds: 7 }, title: 'a3 measured' });
  svc.subtasks.update(s1!.id, { effort: null });
  checkpoint('effort (not tracked)');

  svc.tasks.addLinks(b.id, { prs: ['https://github.com/o/r/pull/1'], commits: ['fedcba9'] });
  svc.tasks.addLinks(b.id, { prs: ['https://github.com/o/r/pull/2'] });
  checkpoint('prs added');
  svc.tasks.update(b.id, { prs: ['https://github.com/o/r/pull/3', 'https://github.com/o/r/pull/1'] });
  checkpoint('prs replaced');

  svc.tasks.update(c.id, { blockedBy: [b.id] });
  svc.tasks.delete(b.id);
  checkpoint('deps + delete B');

  svc.subtasks.restore(s2!.id);
  svc.tasks.restore(b.id);
  svc.tasks.update(a.id, { status: 'todo' });
  checkpoint('restore B + subtask, reopen A');

  svc.milestones.delete(m2.id);
  const many = svc.tasks.createMany({
    projectId,
    tasks: [
      { key: 'd', title: 'D', subtasks: ['d1'] },
      { key: 'e', title: 'E', blockedBy: ['d'] },
    ],
  });
  checkpoint('milestone delete + createMany');

  svc.tasks.update(c.id, { labels: ['tmp', 'ui'], priority: 'p3' });
  svc.tasks.update(b.id, { labelIds: [tmp!.id] });
  svc.tasks.update(a.id, { labels: ['bug'], priority: 'p2' });
  checkpoint('labels + priority on A, B, C');
  svc.labels.delete(tmp!.id);
  checkpoint('label delete detaches B, C');

  svc.subtasks.sync(c.id, {
    items: [
      { title: 'c1', status: 'done' },
      { title: 'c3', status: 'todo' },
    ],
    prune: true,
  });
  checkpoint('sync with prune (promotes C)');

  svc.tasks.release(a.id, bob.id);
  svc.tasks.update(b.id, { status: 'todo' });
  svc.tasks.claim(many.tasks[0]!.id, bob.id);
  checkpoint('release + claim');

  // alice (holding B) goes stale; bob takes her task.
  clock += 60 * 60 * 1000;
  vi.setSystemTime(clock);
  svc.agents.touch(bob.id);
  svc.tasks.claim(b.id, bob.id);
  svc.tasks.update(many.tasks[0]!.id, { status: 'done' });
  svc.tasks.update(many.tasks[0]!.id, { archived: true });
  svc.tasks.archiveDone({ projectId, olderThanDays: 0 });
  checkpoint('stale claim + archive sweep');

  // Activity of other features: a scheduled task (run now, then a scheduler run blocked by the first), a decision
  // proposal and an agent removed by agent cleanup when its last task is done. Only the scheduled tasks are tracked.
  svc.projects.update(projectId, { agentCleanup: { enabled: true } });
  const carol = svc.agents.register({ name: 'carol', project: 'demo' }).agent;
  const job = svc.tasks.create({ projectId, title: 'J', agentId: carol.id });
  svc.tasks.update(job.id, { status: 'done' }, { agentId: carol.id });
  expect(svc.agents.get(carol.id)!.removedAt).not.toBeNull();
  const weekly = svc.schedules.create(projectId, { name: 'Weekly', cron: '@weekly', title: 'S' });
  const run1 = svc.schedules.runNow(weekly.id, { agentId: bob.id });
  svc.schedules.runDue(new Date(clock + 8 * 24 * 60 * 60 * 1000));
  expect(svc.tasks.list(projectId).filter((t) => t.title.startsWith('S ')).length).toBe(2);
  svc.decisions.propose(
    { projectId, title: 'Use SQLite', decision: 'One file', taskId: run1.taskId },
    { agentId: bob.id },
  );
  checkpoint('scheduled tasks, decision, agent removed');

  // Purge leaves gaps in positions (hard-deleted rows keep their slots) and detaches the purged rows' activity, move
  // rows included: their sibling positions must still be undone, and a later status-only move that renumbers the
  // siblings must record them.
  const p = svc.tasks.create({ projectId, title: 'P' });
  const q = svc.tasks.create({ projectId, title: 'Q' });
  const r = svc.tasks.create({ projectId, title: 'R', status: 'blocked' });
  const first = [...loadBoardState(db, projectId).values()].sort((x, y) => x.position - y.position)[0]!;
  svc.tasks.move(p.id, { beforeId: first.id });
  checkpoint('P moved first');
  svc.tasks.delete(p.id);
  svc.trash.purge({ projectId });
  checkpoint('P (and pruned subtasks) purged: gap at position 1');
  svc.tasks.move(q.id, { status: 'blocked', beforeId: r.id });
  checkpoint('status-only move renumbers the siblings');

  return {
    projectId,
    checkpoints,
    ids: {
      a: a.id,
      b: b.id,
      c: c.id,
      m1: m1.id,
      alice: alice.id,
      bob: bob.id,
      carol: carol.id,
      job: job.id,
      bug: bug!.id,
      ui: ui!.id,
      tmp: tmp!.id,
    },
  };
}

/** `state` without the tasks / subtasks that no longer exist (purged: not part of any past board, CONTRACT). */
function withoutPurged(state: ReturnType<typeof plain>, now: BoardState) {
  return state
    .filter((t) => now.has(t.id))
    .map((t) => ({
      ...t,
      blockedBy: t.blockedBy.filter((id) => now.has(id)),
      subtasks: t.subtasks.filter((s) => now.get(t.id)!.subtasks.has(s.id)),
    }));
}

describe('reconstruct', () => {
  it('equals the database at every checkpoint of a varied history (incl. now and before the project)', () => {
    const { projectId, checkpoints } = buildHistory();
    expect(checkpoints.length).toBeGreaterThan(10);
    const nowState = loadBoardState(db, projectId);
    // The purge step really removed something, and the status-only move really renumbered siblings.
    expect(checkpoints.some((cp) => withoutPurged(cp.state, nowState).length < cp.state.length)).toBe(true);
    const lastStatusMove = sqlite
      .prepare(
        "SELECT payload FROM activity WHERE type = 'task.status_changed' ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get() as { payload: string };
    const statusMove = JSON.parse(lastStatusMove.payload) as Record<string, unknown>;
    expect(Object.keys(statusMove.positions as Record<string, number>).length).toBeGreaterThan(0);
    expect(statusMove).not.toHaveProperty('position');
    // Labels and priority changed along the way, and the label delete detached tasks.
    const labelSets = new Set(checkpoints.flatMap((cp) => cp.state.map((t) => `${t.id}:${t.labels.join(',')}`)));
    const priorities = new Set(checkpoints.flatMap((cp) => cp.state.map((t) => t.priority)));
    expect(labelSets.size).toBeGreaterThan(5);
    expect([...priorities].sort()).toEqual(['p0', 'p1', 'p2', 'p3']);
    for (const cp of checkpoints) {
      expect({ label: cp.label, state: plain(svc.timeTravel.reconstruct(projectId, cp.at)) }).toEqual({
        label: cp.label,
        state: withoutPurged(cp.state, nowState),
      });
    }
    expect(plain(svc.timeTravel.reconstruct(projectId, iso(clock + 60_000)))).toEqual(
      plain(loadBoardState(db, projectId)),
    );
    expect(svc.timeTravel.reconstruct(projectId, iso(T0 - 60_000)).size).toBe(0);
  });

  it('leaves sprintId untracked: a sprint move neither changes the reconstruction nor marks a field unknown', () => {
    const { project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const task = svc.tasks.create({ projectId: project.id, title: 'plan me' });
    // No sprints service yet in this test's scope: the row goes in directly (CONTRACT "Sprints").
    const ts = iso(clock);
    sqlite
      .prepare(
        "INSERT INTO sprints (id, project_id, name, start_date, end_date, state, created_at, updated_at) VALUES ('s1', ?, 'S1', '2026-05-01', '2026-05-14', 'planned', ?, ?)",
      )
      .run(project.id, ts, ts);
    tick();
    const at = iso(clock);
    const then = plain(loadBoardState(db, project.id));
    tick();
    svc.tasks.update(task.id, { sprintId: 's1' });
    const row = sqlite
      .prepare("SELECT payload FROM activity WHERE type = 'task.updated' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get() as { payload: string };
    expect(JSON.parse(row.payload)).toEqual({
      changed: ['sprintId'],
      sprintId: { from: null, to: 's1' },
      before: { sprintId: null },
    });
    expect(plain(svc.timeTravel.reconstruct(project.id, at))).toEqual(then);
    expect(plain(svc.timeTravel.reconstruct(project.id, iso(clock + 60_000)))).toEqual(
      plain(loadBoardState(db, project.id)),
    );
  });

  it('ignores a dueDate change (not a tracked field), like estimate', () => {
    const { project } = svc.agents.register({ name: 'tt-due', project: 'tt-due' });
    const t = svc.tasks.create({ projectId: project.id, title: 'Due', dueDate: '2026-05-10' });
    tick();
    const before = iso(clock);
    tick();
    svc.tasks.update(t.id, { dueDate: '2026-06-01', title: 'Due 2' });
    tick();
    svc.tasks.update(t.id, { dueDate: null });
    const then = svc.timeTravel.reconstruct(project.id, before).get(t.id)!;
    expect(then.title).toBe('Due');
    expect(then.unknown.size).toBe(0);
  });

  it('throws NotFoundError for an unknown project', () => {
    expect(() => svc.timeTravel.reconstruct('nope', iso(T0))).toThrow(NotFoundError);
  });

  it('equals the database at every checkpoint of a review-gate history (in_review, send back, approve, priority, labels)', () => {
    const { agent, project } = svc.agents.register({ name: 'rita', project: 'gated' });
    const projectId = project.id;
    svc.projects.update(projectId, { reviewRequired: true, definitionOfDone: ['tests green'] });
    const dodId = svc.projects.mustGet(projectId).definitionOfDone[0]!.id;
    svc.labels.create(projectId, { name: 'bug' });
    const temp = svc.labels.create(projectId, { name: 'temp' });
    const checkpoints: { at: string; state: ReturnType<typeof plain>; label: string }[] = [];
    const checkpoint = (label: string) => {
      checkpoints.push({ at: iso(clock), state: plain(loadBoardState(db, projectId)), label });
      tick();
    };
    const actor = { agentId: agent.id };
    const t = svc.tasks.create({ projectId, title: 'Gated', subtasks: ['step'], priority: 'p1', labels: ['bug'] });
    const other = svc.tasks.create({ projectId, title: 'Other' });
    checkpoint('created');
    svc.tasks.claim(t.id, agent.id);
    checkpoint('claimed');
    svc.tasks.update(
      t.id,
      { status: 'in_review', summary: { changed: 'Done.', files: [], remaining: '' }, dodConfirmed: [dodId] },
      actor,
    );
    checkpoint('in review');
    // A task in review is still edited (priority, labels) while it waits for the human.
    svc.tasks.update(t.id, { priority: 'p0', labels: ['bug', 'temp'] });
    checkpoint('in review, re-prioritised + labelled');
    svc.tasks.returnFromReview(t.id, { comment: 'Add a test.' });
    checkpoint('sent back');
    svc.tasks.move(t.id, { status: 'in_review' }, actor);
    checkpoint('moved to review');
    svc.labels.delete(temp.id);
    checkpoint('label deleted while in review');
    svc.tasks.update(other.id, { status: 'in_review', priority: 'p3' });
    svc.tasks.update(t.id, { status: 'done' });
    checkpoint('approved');
    expect(checkpoints.find((c) => c.label === 'in review')!.state.find((x) => x.id === t.id)!.status).toBe(
      'in_review',
    );
    const relabelled = checkpoints
      .find((c) => c.label === 'in review, re-prioritised + labelled')!
      .state.find((x) => x.id === t.id)!;
    expect(relabelled).toMatchObject({ status: 'in_review', priority: 'p0' });
    expect(relabelled.labels).toHaveLength(2);
    for (const cp of checkpoints) {
      expect({ label: cp.label, state: plain(svc.timeTravel.reconstruct(projectId, cp.at)) }).toEqual({
        label: cp.label,
        state: cp.state,
      });
    }
  });

  it('equals the database around a link write replayed from the hook outbox (backdated row, undone in insertion order)', () => {
    const { project } = svc.agents.register({ name: 'otto', project: 'outbox' });
    const projectId = project.id;
    const t = svc.tasks.create({ projectId, title: 'T', subtasks: ['s'] });
    const subtaskId = t.subtasks[0]!.id;
    const checkpoints: { at: string; state: ReturnType<typeof plain>; label: string }[] = [];
    const checkpoint = (label: string) => {
      checkpoints.push({ at: iso(clock), state: plain(loadBoardState(db, projectId)), label });
      tick();
    };
    checkpoint('created');
    // The hook queued these writes while the server was down: their original time is now.
    const original = iso(clock);
    checkpoint('queued (server down)');
    svc.tasks.addLinks(t.id, { files: ['live.ts'], commits: ['aaaaaaa'] });
    svc.tasks.addLinks(t.id, { subtaskId, files: ['live-sub.ts'] });
    checkpoint('live writes');
    svc.tasks.addLinks(t.id, { files: ['queued.ts'], commits: ['bbbbbbb'] }, undefined, { at: original });
    svc.tasks.addLinks(t.id, { subtaskId, files: ['queued-sub.ts'] }, undefined, { at: original });
    checkpoint('replayed');
    svc.tasks.addLinks(t.id, { files: ['later.ts'] });
    checkpoint('later live write');

    // The replayed rows are dated at the original time (feed order) and record when they were written.
    const rows = svc.activity.listForTask(t.id, 50).filter((a) => a.type === 'links.changed');
    const replayed = rows.filter((a) => a.createdAt === original);
    expect(replayed).toHaveLength(2);
    for (const r of replayed) expect(Date.parse(r.payload.recordedAt as string)).toBeGreaterThan(Date.parse(original));
    expect(rows.filter((a) => a.createdAt !== original).every((a) => !('recordedAt' in a.payload))).toBe(true);

    for (const cp of checkpoints) {
      expect({ label: cp.label, state: plain(svc.timeTravel.reconstruct(projectId, cp.at)) }).toEqual({
        label: cp.label,
        state: cp.state,
      });
    }
  });

  it('treats statuses as opaque strings', () => {
    const state: BoardState = new Map();
    const { projectId } = buildHistory();
    const now = loadBoardState(db, projectId);
    const [first] = now.values();
    state.set(first!.id, { ...first!, status: 'in_review', subtasks: new Map(), unknown: new Set() });
    const rows: UndoRow[] = [
      {
        type: 'task.status_changed',
        taskId: first!.id,
        subtaskId: null,
        agentId: null,
        payload: { from: 'some_future_status', to: 'in_review' },
      },
    ];
    undoActivity(state, rows);
    expect(state.get(first!.id)!.status).toBe('some_future_status');
  });
});

describe('undoActivity on legacy rows (no undo data)', () => {
  const base = () => {
    const { projectId } = buildHistory();
    return loadBoardState(db, projectId);
  };

  it('marks a field unknown when task.updated has no `before`, and a later row with it clears the mark', () => {
    const state = base();
    const [t] = state.values();
    const legacy: UndoRow = {
      type: 'task.updated',
      taskId: t!.id,
      subtaskId: null,
      agentId: null,
      payload: { changed: ['title', 'notes'] },
    };
    undoActivity(state, [legacy]);
    expect([...state.get(t!.id)!.unknown].sort()).toEqual(['notes', 'title']);
    const older: UndoRow = { ...legacy, payload: { changed: ['title'], before: { title: 'old' } } };
    undoActivity(state, [older]);
    expect(state.get(t!.id)!.title).toBe('old');
    expect([...state.get(t!.id)!.unknown]).toEqual(['notes']);
  });

  it('undoes a milestone move from `before`; the `milestoneId {from, to}` of the row is informational', () => {
    const state = base();
    const [t] = state.values();
    state.get(t!.id)!.milestoneId = 'm2';
    const row: UndoRow = {
      type: 'task.updated',
      taskId: t!.id,
      subtaskId: null,
      agentId: null,
      payload: { changed: ['milestoneId'], milestoneId: { from: 'm1', to: 'm2' }, before: { milestoneId: 'm1' } },
    };
    undoActivity(state, [row]);
    expect(state.get(t!.id)!.milestoneId).toBe('m1');
    expect([...state.get(t!.id)!.unknown]).toEqual([]);
  });

  it('restores replaced notes from their note version; a pruned version makes the notes unknown', () => {
    const state = base();
    const [t] = state.values();
    const row = (notesVersionId: string): UndoRow => ({
      type: 'task.updated',
      taskId: t!.id,
      subtaskId: null,
      agentId: null,
      payload: { changed: ['notes'], notesVersionId },
    });
    undoActivity(state, [row('v1')], (id) => (id === 'v1' ? 'old text' : undefined));
    expect(state.get(t!.id)!.notes).toBe('old text');
    undoActivity(state, [row('pruned')], () => undefined);
    expect(state.get(t!.id)!.unknown.has('notes')).toBe(true);
  });

  it('makes every position unknown for a legacy move', () => {
    const state = base();
    const [t] = state.values();
    undoActivity(state, [
      {
        type: 'task.updated',
        taskId: t!.id,
        subtaskId: null,
        agentId: null,
        payload: { changed: ['position'], from: 1, to: 3 },
      },
    ]);
    for (const task of state.values()) expect(task.unknown.has('position')).toBe(true);
  });

  it('undoes the sibling positions of a purged (detached) task move; a legacy one makes them unknown, a PATCH is ignored', () => {
    const state = base();
    const [t, u] = state.values();
    const detached = (type: UndoRow['type'], payload: Record<string, unknown>): UndoRow => ({
      type,
      taskId: null,
      subtaskId: null,
      agentId: null,
      payload,
    });
    undoActivity(state, [detached('task.status_changed', { from: 'todo', to: 'done', positions: { [t!.id]: 42 } })]);
    expect(state.get(t!.id)!.position).toBe(42);
    const before = plain(state);
    undoActivity(state, [detached('task.updated', { changed: ['position'], before: { position: 7 } })]);
    undoActivity(state, [detached('task.updated', { changed: ['title'], before: { title: 'x' } })]);
    expect(plain(state)).toEqual(before);
    undoActivity(state, [detached('task.updated', { changed: ['position'], from: 1, to: 2 })]);
    expect(state.get(u!.id)!.unknown.has('position')).toBe(true);
  });

  it('undoes the sibling positions of a purged (detached) subtask move', () => {
    const state = base();
    const task = [...state.values()].find((x) => x.subtasks.size > 1)!;
    const [s1] = task.subtasks.values();
    undoActivity(state, [
      {
        type: 'subtask.updated',
        taskId: task.id,
        subtaskId: null,
        agentId: null,
        payload: { changed: ['position'], from: 1, to: 2, positions: { [s1!.id]: 9 } },
      },
    ]);
    expect(task.subtasks.get(s1!.id)!.position).toBe(9);
  });

  it('undoes a legacy links.changed by set difference and marks a removal unknown (order lost)', () => {
    const state = base();
    const [t] = state.values();
    t!.files = ['b', 'c'];
    undoActivity(state, [
      {
        type: 'links.changed',
        taskId: t!.id,
        subtaskId: null,
        agentId: null,
        payload: { subtaskId: null, added: { files: ['c'], commits: [] }, removed: { files: ['a'], commits: [] } },
      },
    ]);
    expect(t!.files).toEqual(['b', 'a']);
    expect(t!.unknown.has('files')).toBe(true);
  });

  it('a legacy milestone.deleted makes the milestone of every task without one unknown', () => {
    const state = base();
    undoActivity(state, [
      {
        type: 'milestone.deleted',
        taskId: null,
        subtaskId: null,
        agentId: null,
        payload: { name: 'x', detachedTasks: 2 },
      },
    ]);
    for (const t of state.values()) expect(t.unknown.has('milestoneId')).toBe(t.milestoneId === null);
  });

  it("a label.deleted puts the label back on its tasks; a legacy one makes every task's labels unknown", () => {
    const state = base();
    const [t, u] = state.values();
    undoActivity(state, [
      {
        type: 'label.deleted',
        taskId: null,
        subtaskId: null,
        agentId: null,
        payload: { name: 'x', detachedTasks: 1, labelId: 'zz', taskIds: [t!.id, 'gone'] },
      },
    ]);
    expect(state.get(t!.id)!.labels).toContain('zz');
    expect(state.get(u!.id)!.labels).not.toContain('zz');
    undoActivity(state, [
      { type: 'label.deleted', taskId: null, subtaskId: null, agentId: null, payload: { name: 'x', detachedTasks: 2 } },
    ]);
    for (const task of state.values()) expect(task.unknown.has('labels')).toBe(true);
  });

  it('ignores a sprint move (`sprintId` is not tracked): nothing changes, nothing becomes unknown', () => {
    const state = base();
    const [t] = state.values();
    const before = plain(state);
    const row: UndoRow = {
      type: 'task.updated',
      taskId: t!.id,
      subtaskId: null,
      agentId: null,
      payload: { changed: ['sprintId'], sprintId: { from: 's1', to: 's2' }, before: { sprintId: 's1' } },
    };
    undoActivity(state, [row]);
    expect(plain(state)).toEqual(before);
  });

  it('skips rows of tasks it does not know (purged)', () => {
    const state = base();
    const before = plain(state);
    undoActivity(state, [{ type: 'task.created', taskId: 'gone', subtaskId: null, agentId: null, payload: {} }]);
    expect(plain(state)).toEqual(before);
  });
});

describe('planRestore', () => {
  it('trashes what was created since, writes back known fields only, and lists unrecoverable ones', () => {
    const { projectId, checkpoints } = buildHistory();
    const current = loadBoardState(db, projectId);
    const target = loadBoardState(db, projectId);
    // A task without labels (refs.labelIds is empty, so a labelled one would also get a `labels` write); not the
    // first row: the row order follows whichever index SQLite picks.
    const t = [...target.values()].find((x) => x.title === 'B');
    t!.title = 'was';
    t!.notes = 'unknowable';
    t!.unknown.add('notes');
    const refs = { milestoneIds: new Set<string>(), agentIds: new Set<string>(), labelIds: new Set<string>() };
    const plan = planRestore(checkpoints[0]!.at, target, current, refs);
    expect(plan.changes).toContainEqual({ kind: 'task', id: t!.id, fields: { title: 'was' } });
    expect(plan.unrecoverable.find((u) => u.taskId === t!.id && u.subtaskId === null)?.fields).toEqual(['notes']);
    // Same input -> same token; another moment -> another token.
    expect(planRestore(checkpoints[0]!.at, target, current, refs).token).toBe(plan.token);
    expect(planRestore(checkpoints[1]!.at, target, current, refs).token).not.toBe(plan.token);
  });

  it('never points a task at a milestone deleted since', () => {
    const { projectId, checkpoints, ids } = buildHistory();
    const at = checkpoints.find((c) => c.label === 'update A fields')!.at;
    const board = svc.timeTravel.board(projectId, at);
    const a = board.tasks.find((t) => t.id === ids.a)!;
    // A had milestone v2 then; v2 is deleted now: shown, but not restorable.
    expect(a.milestoneId).not.toBeNull();
    expect(board.restore.unrecoverable.find((u) => u.taskId === ids.a)?.fields).toContain('milestoneId');
  });

  it('never puts a label deleted since back on a task', () => {
    const { projectId, checkpoints, ids } = buildHistory();
    const at = checkpoints.find((c) => c.label === 'labels + priority on A, B, C')!.at;
    // C had tmp + ui then; tmp is deleted now: its label set is shown but not restorable.
    expect(svc.timeTravel.reconstruct(projectId, at).get(ids.c)!.labels).toEqual([ids.tmp, ids.ui].sort());
    const board = svc.timeTravel.board(projectId, at);
    expect(board.tasks.find((t) => t.id === ids.c)!.changedFields).toContain('labels');
    expect(board.restore.unrecoverable.find((u) => u.taskId === ids.c)?.fields).toEqual(['labels']);
    expect(board.restore.unrecoverable.find((u) => u.taskId === ids.a)).toBeUndefined();
  });
});

describe('labels deleted since', () => {
  it('previews the surviving labels and priority, and restores the surviving labels (the deleted one listed)', async () => {
    const { project } = svc.agents.register({ name: 'l', project: 'labels' });
    const projectId = project.id;
    const [x, y, z] = ['x', 'y', 'z'].map((name) => svc.labels.create(projectId, { name, color: 'blue' }));
    const t = svc.tasks.create({ projectId, title: 'T', labelIds: [y!.id, x!.id], priority: 'p0' });
    tick();
    const at = iso(clock);
    tick();
    svc.tasks.update(t.id, { labelIds: [x!.id, z!.id], priority: 'p3' });
    svc.labels.delete(x!.id);
    svc.labels.update(y!.id, { name: 'why' });
    tick();

    const board = TimeTravelBoardSchema.parse(svc.timeTravel.board(projectId, at));
    const item = board.tasks.find((i) => i.id === t.id)!;
    // Current names / colours of the labels that still exist; x was deleted since.
    expect(item).toMatchObject({
      priority: 'p0',
      labels: [{ id: y!.id, name: 'why', color: 'blue' }],
      deletedLabels: 1,
    });
    expect(item.changedFields).toEqual(expect.arrayContaining(['labels', 'priority']));
    expect(board.restore.unrecoverable).toEqual([{ taskId: t.id, subtaskId: null, title: 'T', fields: ['labels'] }]);

    await svc.timeTravel.restore(projectId, at, board.restore.token);
    expect(svc.tasks.mustGet(t.id)).toMatchObject({ priority: 'p0', labels: [{ id: y!.id, name: 'why' }] });
    const update = svc.activity
      .listForTask(t.id, 20)
      .find((r) => r.type === 'task.updated' && r.payload.via === 'restore')!;
    expect(update.payload).toMatchObject({ labels: { added: ['why'], removed: ['z'] }, before: { labels: [z!.id] } });
    // Nothing left to write; the lost label is still reported.
    tick();
    const again = svc.timeTravel.board(projectId, at);
    expect(again.restore.changes).toBe(0);
    expect(again.restore.unrecoverable.map((u) => u.fields)).toEqual([['labels']]);
  });
});

describe('board (preview)', () => {
  it('shows the board at a moment with its difference to now', () => {
    const { projectId, checkpoints, ids } = buildHistory();
    const at = checkpoints.find((c) => c.label === 'create A')!.at;
    const board = TimeTravelBoardSchema.parse(svc.timeTravel.board(projectId, at));
    expect(board.tasks.map((t) => t.title)).toEqual(['A']);
    expect(board.tasks[0]).toMatchObject({ id: ids.a, status: 'todo', change: 'changed', subtaskCounts: { todo: 3 } });
    expect(board.tasks[0]!.changedFields).toEqual(
      expect.arrayContaining(['title', 'description', 'notes', 'subtasks']),
    );
    expect(board.added.map((t) => t.title).sort()).toEqual([
      'B',
      'C',
      'D',
      'E',
      'J',
      'Q',
      'R',
      expect.stringMatching(/^S /),
      expect.stringMatching(/^S /),
    ]);
    expect(board.restore.changes).toBeGreaterThan(0);
    expect(board.restore.unrecoverable).toEqual([]);
  });

  it('marks a task live then and in the trash now as removed', () => {
    const { projectId, checkpoints, ids } = buildHistory();
    const at = checkpoints.at(-1)!.at;
    tick();
    svc.tasks.delete(ids.c);
    const board = svc.timeTravel.board(projectId, at);
    expect(board.tasks.find((t) => t.id === ids.c)).toMatchObject({ change: 'removed' });
    expect(board.restore).toMatchObject({ changes: 1, tasks: 1, subtasks: 0 });
  });
});

describe('restore', () => {
  it('backs up, writes the moment back in one go, logs project.restored, and stays undoable', async () => {
    const { projectId, checkpoints, ids } = buildHistory();
    const target = checkpoints.find((c) => c.label === 'links')!;
    const beforeRestore = plain(loadBoardState(db, projectId));
    const beforeAt = iso(clock);
    tick();
    const preview = svc.timeTravel.board(projectId, target.at);
    events.length = 0;

    const result = await svc.timeTravel.restore(projectId, target.at, preview.restore.token);
    expect(result).toMatchObject({ projectId, at: target.at, changes: preview.restore.changes });
    expect(existsSync(result.backupPath)).toBe(true);
    expect(result.backupPath.startsWith(join(dir, 'backups'))).toBe(true);

    // Every task / subtask of the moment is back (but A's milestone, deleted since: listed as unrecoverable); tasks
    // and subtasks created since are in the trash.
    expect(preview.restore.unrecoverable).toEqual([
      { taskId: ids.a, subtaskId: null, title: 'A2', fields: ['milestoneId'] },
    ]);
    const now = plain(loadBoardState(db, projectId));
    const wanted = new Map(withoutPurged(target.state, loadBoardState(db, projectId)).map((t) => [t.id, t]));
    for (const t of now) {
      const w0 = wanted.get(t.id);
      if (!w0) {
        expect(t.deleted).toBe(true);
        continue;
      }
      const w = t.id === ids.a ? { ...w0, milestoneId: null } : w0;
      const wantedSubs = new Map(w.subtasks.map((s) => [s.id, s]));
      expect({ ...t, subtasks: t.subtasks.filter((s) => wantedSubs.has(s.id)) }).toEqual(w);
      for (const s of t.subtasks) if (!wantedSubs.has(s.id)) expect(s.deleted).toBe(true);
    }

    // Live agents holding written tasks got their direct message after the restore's own row.
    const log = svc.activity.listForProject(projectId, 10).filter((r) => r.type !== 'message.posted');
    expect(log[0]).toMatchObject({
      type: 'project.restored',
      agentId: null,
      payload: { at: target.at, backupPath: result.backupPath },
    });
    expect(result.notifiedAgentIds.length).toBeGreaterThan(0);
    // C's label (ui) and priority (p3) since the moment are taken back like a regular update, with undo data.
    expect(svc.tasks.mustGet(ids.c)).toMatchObject({ priority: 'p2', labels: [] });
    const cUpdate = svc.activity
      .listForTask(ids.c, 50)
      .find((a) => a.type === 'task.updated' && a.payload.via === 'restore')!;
    expect(cUpdate.payload).toMatchObject({
      changed: expect.arrayContaining(['priority', 'labels']),
      labels: { added: [], removed: ['ui'] },
      before: { priority: 'p3', labels: [ids.ui] },
    });
    // A restored milestone move records the old and new id like a regular update.
    for (const a of svc.activity.listForProject(projectId, 500)) {
      if (
        a.type === 'task.updated' &&
        a.payload.via === 'restore' &&
        Array.isArray(a.payload.changed) &&
        a.payload.changed.includes('milestoneId')
      ) {
        expect(a.payload.milestoneId).toEqual({
          from: (a.payload.before as { milestoneId: string | null }).milestoneId,
          to: expect.toSatisfy((v) => v === null || typeof v === 'string'),
        });
      }
    }
    // Like the regular services: task.changed per written task, subtask.changed per written subtask, one activity.added.
    const after = plain(loadBoardState(db, projectId));
    const changedTasks = after
      .filter((t) => JSON.stringify(t) !== JSON.stringify(beforeRestore.find((b) => b.id === t.id)))
      .map((t) => t.id);
    const taskEvents = new Set(events.filter((e) => e.type === 'task.changed').map((e) => e.taskId));
    expect(changedTasks.length).toBeGreaterThan(0);
    for (const id of changedTasks) expect(taskEvents).toContain(id);
    expect(taskEvents.has(undefined)).toBe(false);
    const changedSubtasks = after.flatMap((t) =>
      t.subtasks
        .filter(
          (s) =>
            JSON.stringify(s) !==
            JSON.stringify(beforeRestore.find((b) => b.id === t.id)?.subtasks.find((x) => x.id === s.id)),
        )
        .map((s) => s.id),
    );
    const subtaskEvents = new Set(events.filter((e) => e.type === 'subtask.changed').map((e) => e.subtaskId));
    expect(changedSubtasks.length).toBeGreaterThan(0);
    for (const id of changedSubtasks) expect(subtaskEvents).toContain(id);
    expect(events.filter((e) => e.type === 'activity.added')).toEqual([{ type: 'activity.added', projectId }]);

    // The restore is itself in the log: the moment still reconstructs, and so does the board right before the restore.
    tick();
    expect(plain(svc.timeTravel.reconstruct(projectId, target.at))).toEqual(
      withoutPurged(target.state, loadBoardState(db, projectId)),
    );
    expect(plain(svc.timeTravel.reconstruct(projectId, beforeAt))).toEqual(beforeRestore);
    // Nothing left to restore.
    expect(svc.timeTravel.board(projectId, target.at).restore.changes).toBe(0);
  });

  it('wakes the waiters of trashed tasks and refreshes their dependents, records the DoD snapshot', async () => {
    const { project } = svc.agents.register({ name: 'z', project: 'events' });
    const projectId = project.id;
    svc.projects.update(projectId, { definitionOfDone: ['tests green'] });
    const kept = svc.tasks.create({ projectId, title: 'kept' });
    svc.tasks.update(kept.id, { status: 'done', archived: true });
    const dependent = svc.tasks.create({ projectId, title: 'dependent', blockedBy: [kept.id] });
    tick();
    const at = iso(clock);
    tick();
    const fresh = svc.tasks.create({ projectId, title: 'fresh' });
    const waiter = svc.tasks.create({ projectId, title: 'waiter', blockedBy: [fresh.id] });
    const question = svc.questions.ask(fresh.id, { question: 'ok?' });
    svc.tasks.update(kept.id, { status: 'todo' });
    tick();
    const preview = svc.timeTravel.board(projectId, at);
    events.length = 0;
    await svc.timeTravel.restore(projectId, at, preview.restore.token);

    expect(events).toContainEqual({ type: 'question.changed', projectId, taskId: fresh.id, questionId: question.id });
    expect(events).toContainEqual({ type: 'task.changed', projectId, taskId: fresh.id, status: 'todo' });
    // waiter was created after `at` too (trashed), but it is also fresh's dependent; kept crosses done.
    expect(events).toContainEqual({ type: 'task.changed', projectId, taskId: waiter.id, status: 'todo' });
    expect(events).toContainEqual({ type: 'task.changed', projectId, taskId: kept.id, status: 'done', from: 'todo' });
    // Not written by the restore itself: refreshed because kept (its prerequisite) is done again.
    expect(preview.tasks.find((t) => t.id === dependent.id)!.change).toBeNull();
    expect(events).toContainEqual({ type: 'task.changed', projectId, taskId: dependent.id, status: 'todo' });
    const log = svc.activity.listForTask(kept.id, 10);
    expect(log.find((a) => a.type === 'task.status_changed')!.payload).toMatchObject({
      from: 'todo',
      to: 'done',
      dod: { confirmed: 0, total: 1 },
      via: 'restore',
    });
    expect(log.find((a) => a.type === 'task.archived')!.payload).toMatchObject({ via: 'restore' });
    expect(svc.tasks.mustGet(kept.id)).toMatchObject({ status: 'done', archivedAt: expect.any(String) });
  });

  it('restores a removed assignee that gets an open task back (agent cleanup), and never removes one', async () => {
    const { agent: dana, project } = svc.agents.register({ name: 'dana', project: 'cleanup' });
    const projectId = project.id;
    svc.projects.update(projectId, { agentCleanup: { enabled: true } });
    const t = svc.tasks.create({ projectId, title: 'T', agentId: dana.id });
    tick();
    const at = iso(clock);
    tick();
    svc.tasks.update(t.id, { status: 'done' }, { agentId: dana.id });
    expect(svc.agents.get(dana.id)!.removedAt).not.toBeNull();
    tick();
    const reopen = svc.timeTravel.board(projectId, at);
    await svc.timeTravel.restore(projectId, at, reopen.restore.token);
    expect(svc.tasks.mustGet(t.id)).toMatchObject({ status: 'todo', assignedAgentId: dana.id });
    expect(svc.agents.get(dana.id)!.removedAt).toBeNull();
    expect(svc.activity.listForProject(projectId, 5).map((a) => a.type)).toContain('agent.restored');

    // Restoring the done moment again does not remove the agent (a restore is not a task-done trigger).
    tick();
    const doneAt = iso(clock - 2000);
    const redo = svc.timeTravel.board(projectId, doneAt);
    expect(redo.restore.changes).toBeGreaterThan(0);
    await svc.timeTravel.restore(projectId, doneAt, redo.restore.token);
    expect(svc.tasks.mustGet(t.id).status).toBe('done');
    expect(svc.agents.get(dana.id)!.removedAt).toBeNull();
  });

  /** A gated project whose task was in review at `at` and approved (done) since; its agent was removed on approval. */
  function reviewedSince() {
    const { agent, project } = svc.agents.register({ name: 'remy', project: 'review' });
    const projectId = project.id;
    svc.projects.update(projectId, {
      reviewRequired: true,
      definitionOfDone: ['tests green'],
      agentCleanup: { enabled: true },
    });
    const t = svc.tasks.create({ projectId, title: 'T', agentId: agent.id });
    const dodId = svc.projects.mustGet(projectId).definitionOfDone[0]!.id;
    svc.tasks.update(t.id, { status: 'in_review', dodConfirmed: [dodId] }, { agentId: agent.id });
    tick();
    const at = iso(clock);
    tick();
    svc.tasks.update(t.id, { status: 'done' });
    expect(svc.agents.get(agent.id)!.removedAt).not.toBeNull();
    tick();
    return { agent, projectId, task: t, at };
  }

  it('gate on: brings a task back to in_review with a DoD snapshot; finished work does not restore its removed agent', async () => {
    const { agent, projectId, task, at } = reviewedSince();
    const preview = svc.timeTravel.board(projectId, at);
    expect(preview.tasks.find((t) => t.id === task.id)).toMatchObject({
      status: 'in_review',
      change: 'changed',
      changedFields: ['status'],
    });
    expect(preview.restore.unrecoverable).toEqual([]);
    await svc.timeTravel.restore(projectId, at, preview.restore.token);
    const restored = svc.tasks.mustGet(task.id);
    expect(restored.status).toBe('in_review');
    expect(restored.dodCheck).toMatchObject({ items: [{ text: 'tests green', confirmed: false }] });
    const log = svc.activity.listForTask(task.id, 10);
    expect(log.find((a) => a.type === 'task.status_changed')!.payload).toMatchObject({
      from: 'done',
      to: 'in_review',
      dod: { confirmed: 0, total: 1 },
      via: 'restore',
    });
    // In review = finished work waiting for the human, not work for the agent.
    expect(svc.agents.get(agent.id)!.removedAt).not.toBeNull();
    // Not claimable after the restore either.
    expect(svc.agents.register({ name: 'other', project: 'review' }).claimableTasks.map((t) => t.id)).not.toContain(
      task.id,
    );
  });

  it('gate off: never writes in_review; the status stays as it is and is listed as unrecoverable', async () => {
    const { projectId, task, at } = reviewedSince();
    const gated = svc.timeTravel.board(projectId, at);
    svc.projects.update(projectId, { reviewRequired: false });
    const preview = svc.timeTravel.board(projectId, at);
    // The past board still shows where the task was; only the restore leaves the status alone.
    expect(preview.tasks.find((t) => t.id === task.id)).toMatchObject({ status: 'in_review', change: 'changed' });
    expect(preview.restore.unrecoverable).toEqual([
      { taskId: task.id, subtaskId: null, title: 'T', fields: ['status'] },
    ]);
    expect(preview.restore.token).not.toBe(gated.restore.token);
    await expect(svc.timeTravel.restore(projectId, at, gated.restore.token)).rejects.toThrow(ConflictError);
    expect(preview.restore.changes).toBe(0);
    await expect(svc.timeTravel.restore(projectId, at, preview.restore.token)).rejects.toThrow(ConflictError);
    expect(svc.tasks.mustGet(task.id).status).toBe('done');
    expect(sqlite.prepare("SELECT COUNT(*) FROM tasks WHERE status = 'in_review'").pluck().get()).toBe(0);
  });

  it('a stale token is a 409 and writes nothing (no backup either)', async () => {
    const { projectId, checkpoints, ids } = buildHistory();
    const at = checkpoints[2]!.at;
    const preview = svc.timeTravel.board(projectId, at);
    tick();
    svc.tasks.update(ids.c, { title: 'changed meanwhile' });
    const before = plain(loadBoardState(db, projectId));
    await expect(svc.timeTravel.restore(projectId, at, preview.restore.token)).rejects.toThrow(ConflictError);
    expect(plain(loadBoardState(db, projectId))).toEqual(before);
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  });

  it('an edit since the preview to a value the restore would overwrite is a 409, even when the planned writes are the same', async () => {
    const { projectId, checkpoints, ids } = buildHistory();
    const at = checkpoints.find((c) => c.label === 'create A')!.at;
    const preview = svc.timeTravel.board(projectId, at);
    tick();
    // The restore writes A's title back to 'A' either way; the user confirmed overwriting 'A2', not 'edited meanwhile'.
    svc.tasks.update(ids.a, { title: 'edited meanwhile' });
    expect(svc.timeTravel.board(projectId, at).restore.changes).toBe(preview.restore.changes);
    const before = plain(loadBoardState(db, projectId));
    await expect(svc.timeTravel.restore(projectId, at, preview.restore.token)).rejects.toThrow(
      /changed since the preview/,
    );
    expect(plain(loadBoardState(db, projectId))).toEqual(before);
  });

  it('adds and replaces PRs: reconstruct follows them, and a restore writes them back undoably', async () => {
    const { project } = svc.agents.register({ name: 'pat', project: 'prs' });
    const projectId = project.id;
    const t = svc.tasks.create({ projectId, title: 'T', subtasks: ['s'] });
    const pr = (n: number) => `https://github.com/o/r/pull/${n}`;
    tick();
    const empty = iso(clock);
    tick();
    svc.tasks.addLinks(t.id, { prs: [pr(1)], files: ['a.ts'] });
    svc.tasks.addLinks(t.id, { prs: [pr(2)] });
    const added = iso(clock);
    tick();
    svc.tasks.update(t.id, { prs: [pr(3), pr(1)] });
    svc.tasks.addLinks(t.id, { subtaskId: t.subtasks[0]!.id, commits: ['abc1234'] });
    const replaced = iso(clock);
    tick();
    const prsAt = (at: string) => svc.timeTravel.reconstruct(projectId, at).get(t.id)!;
    expect(prsAt(empty)).toMatchObject({ prs: [], files: [] });
    expect(prsAt(added)).toMatchObject({ prs: [pr(1), pr(2)], files: ['a.ts'] });
    expect(prsAt(replaced)).toMatchObject({ prs: [pr(3), pr(1)], files: ['a.ts'] });
    expect([...prsAt(empty).unknown]).toEqual([]);
    // The undo data is recorded with the rows that changed the PRs only.
    const payloads = svc.activity
      .listForTask(t.id, 50)
      .filter((a) => a.type === 'links.changed')
      .map((a) => a.payload.before as Record<string, unknown>);
    expect(payloads).toEqual([
      { files: [], commits: [] },
      { files: ['a.ts'], commits: [], prs: [pr(1), pr(2)] },
      { files: ['a.ts'], commits: [], prs: [pr(1)] },
      { files: [], commits: [], prs: [] },
    ]);

    // The preview shows the PR change; the restore writes the list back and logs undo data for it.
    const preview = svc.timeTravel.board(projectId, added);
    expect(preview.tasks.find((x) => x.id === t.id)!.changedFields).toContain('prs');
    await svc.timeTravel.restore(projectId, added, preview.restore.token);
    expect(svc.tasks.get(t.id)!.prs).toEqual([pr(1), pr(2)]);
    tick();
    expect(prsAt(replaced).prs).toEqual([pr(3), pr(1)]);
    expect(svc.timeTravel.board(projectId, added).restore.changes).toBe(0);
  });

  it('lists the tasks it writes that live agents hold, and sends each of those agents one direct message', async () => {
    const { agent: alice, project } = svc.agents.register({ name: 'alice', project: 'held' });
    const projectId = project.id;
    const bob = svc.agents.register({ name: 'bob', project: 'held' }).agent;
    const a = svc.tasks.create({ projectId, title: 'A', agentId: alice.id });
    const b = svc.tasks.create({ projectId, title: 'B', agentId: bob.id });
    const c = svc.tasks.create({ projectId, title: 'C' });
    const d = svc.tasks.create({ projectId, title: 'D', agentId: alice.id });
    const e = svc.tasks.create({ projectId, title: 'E', agentId: alice.id });
    tick();
    const at = iso(clock);
    tick();
    svc.tasks.update(a.id, { title: 'A2' });
    svc.tasks.update(b.id, { title: 'B2' });
    svc.tasks.update(c.id, { title: 'C2' });
    svc.subtasks.add(d.id, { titles: ['new step'] });
    // bob goes silent past the stale threshold; alice keeps calling. E is not written by the restore.
    clock += 20 * 60 * 1000;
    vi.setSystemTime(clock);
    svc.agents.register({ name: 'alice', project: 'held' });
    expect(svc.agents.isStale(svc.agents.get(bob.id)!)).toBe(true);

    const preview = svc.timeTravel.board(projectId, at);
    expect(preview.restore.liveAgentTasks).toEqual([
      { taskId: a.id, title: 'A2', agentId: alice.id, agentName: 'alice' },
      { taskId: d.id, title: 'D', agentId: alice.id, agentName: 'alice' },
    ]);
    expect(preview.restore.liveAgentTasks.some((t) => t.taskId === e.id)).toBe(false);

    const result = await svc.timeTravel.restore(projectId, at, preview.restore.token);
    expect(result.notifiedAgentIds).toEqual([alice.id]);
    const inbox = svc.messages.read({ agentId: alice.id }).messages;
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ fromAgentId: null, toAgentId: alice.id });
    expect(inbox[0]!.text).toContain(`"A2" (${a.id})`);
    expect(inbox[0]!.text).toContain(`"D" (${d.id})`);
    expect(inbox[0]!.text).toContain(at);
    expect(svc.messages.read({ agentId: bob.id }).messages).toEqual([]);
    // The restore's row first, then the message.
    expect(svc.activity.listForProject(projectId, 2).map((r) => r.type)).toEqual([
      'message.posted',
      'project.restored',
    ]);
  });

  it('logs a summary (counts per kind, affected tasks) and sends webhooks that summary without the backup path', async () => {
    const { project } = svc.agents.register({ name: 'w', project: 'hooked' });
    const projectId = project.id;
    svc.webhooks.create(
      projectId,
      CreateWebhookInput.parse({ name: 'h', url: 'https://hooks.example.com/x', events: ['project.restored'] }),
    );
    const a = svc.tasks.create({ projectId, title: 'A', subtasks: ['one'] });
    const b = svc.tasks.create({ projectId, title: 'B' });
    svc.tasks.delete(b.id);
    tick();
    const at = iso(clock);
    tick();
    svc.tasks.update(a.id, { title: 'A2' });
    svc.subtasks.add(a.id, { titles: ['two'] });
    svc.tasks.restore(b.id);
    const c = svc.tasks.create({ projectId, title: 'C' });
    tick();
    const preview = svc.timeTravel.board(projectId, at);
    const result = await svc.timeTravel.restore(projectId, at, preview.restore.token);

    const row = svc.activity.listForProject(projectId, 10).find((r) => r.type === 'project.restored')!;
    const summary = {
      at,
      changes: 4,
      tasks: 3,
      subtasks: 1,
      counts: { tasks: { trashed: 2, restored: 0, updated: 1 }, subtasks: { trashed: 1, restored: 0, updated: 0 } },
      affectedTasks: [
        { id: a.id, title: 'A' },
        { id: b.id, title: 'B' },
        { id: c.id, title: 'C' },
      ],
      affectedTasksTotal: 3,
    };
    expect(row.payload).toEqual({ ...summary, backupPath: result.backupPath });
    const deliveries = sqlite
      .prepare("SELECT envelope FROM webhook_deliveries WHERE event = 'project.restored'")
      .all() as { envelope: string }[];
    expect(deliveries).toHaveLength(1);
    const envelope = JSON.parse(deliveries[0]!.envelope) as { data: Record<string, unknown> };
    expect(envelope.data).toEqual(summary);
    expect(deliveries[0]!.envelope).not.toContain('awm-pre-restore');
  });

  it('nothing to restore is a 409', async () => {
    const { projectId } = buildHistory();
    const at = iso(clock);
    const preview = svc.timeTravel.board(projectId, at);
    expect(preview.restore.changes).toBe(0);
    await expect(svc.timeTravel.restore(projectId, at, preview.restore.token)).rejects.toThrow(/Nothing to restore/);
  });

  it('a failing backup is a 409 and writes nothing', async () => {
    const { projectId, checkpoints } = buildHistory();
    const at = checkpoints[1]!.at;
    const preview = svc.timeTravel.board(projectId, at);
    const before = plain(loadBoardState(db, projectId));
    // A file where the backup directory should be.
    const blocker = join(dir, 'blocker');
    sqlite.prepare('VACUUM INTO ?').run(blocker);
    await expect(
      svc.timeTravel.restore(projectId, at, preview.restore.token, { backupDir: join(blocker, 'sub') }),
    ).rejects.toThrow(/Cannot write the backup/);
    expect(plain(loadBoardState(db, projectId))).toEqual(before);
  });

  it('refuses an in-memory database (no backup possible)', async () => {
    const mem = openDb(':memory:');
    const memSvc = createServices(mem.db, new EventBus());
    const p = memSvc.projects.create({ name: 'm' });
    const at = iso(clock);
    tick();
    memSvc.tasks.create({ projectId: p.id, title: 'x' });
    const preview = memSvc.timeTravel.board(p.id, at);
    await expect(memSvc.timeTravel.restore(p.id, at, preview.restore.token)).rejects.toThrow(/in-memory/);
    expect(memSvc.tasks.list(p.id)).toHaveLength(1);
    mem.sqlite.close();
  });
});

describe('custom field values', () => {
  /** A project with a choice, a multi_choice and a number field; `opt(field, name)` = an option id. */
  function fieldsProject() {
    const { project } = svc.agents.register({ name: 'f', project: 'fields' });
    const projectId = project.id;
    const sev = svc.fields.create(projectId, {
      name: 'Severity',
      type: 'choice',
      options: [{ name: 'low' }, { name: 'mid' }, { name: 'high' }],
    });
    const tags = svc.fields.create(projectId, {
      name: 'Tags',
      type: 'multi_choice',
      options: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
    });
    const pts = svc.fields.create(projectId, { name: 'Points', type: 'number' });
    const opt = (f: { options: { id: string; name: string }[] }, name: string) =>
      f.options.find((o) => o.name === name)!.id;
    return { projectId, sev, tags, pts, opt };
  }

  /** The `task.updated` row a restore wrote on the task. */
  const restoreUpdate = (taskId: string) =>
    svc.activity.listForTask(taskId, 50).find((r) => r.type === 'task.updated' && r.payload.via === 'restore');

  it('reconstructs values changed and set after the moment, restores them (a required one cleared too), undoably', async () => {
    const { projectId, sev, tags, pts, opt } = fieldsProject();
    const t = svc.tasks.create({ projectId, title: 'T', fields: { Severity: 'low', Tags: ['b', 'a'] } });
    tick();
    const at = iso(clock);
    const atState = plain(loadBoardState(db, projectId));
    tick();
    svc.tasks.update(t.id, { fields: { Severity: 'high', Tags: ['c'], Points: 3 } });
    svc.fields.update(pts.id, { required: true });
    tick();

    const then = { [sev.id]: opt(sev, 'low'), [tags.id]: [opt(tags, 'a'), opt(tags, 'b')] };
    expect(svc.timeTravel.reconstruct(projectId, at).get(t.id)!.fields).toEqual(then);
    expect(plain(svc.timeTravel.reconstruct(projectId, at))).toEqual(atState);
    const board = TimeTravelBoardSchema.parse(svc.timeTravel.board(projectId, at));
    const item = board.tasks.find((i) => i.id === t.id)!;
    expect(item).toMatchObject({ change: 'changed', changedFields: ['fields'], unknown: [] });
    expect(board.restore).toMatchObject({ changes: 1, tasks: 1, unrecoverable: [] });

    const beforeRestore = plain(loadBoardState(db, projectId));
    const beforeAt = iso(clock);
    tick();
    await svc.timeTravel.restore(projectId, at, board.restore.token);
    // The required Points value is cleared (a restore checks no field rules).
    expect(svc.tasks.mustGet(t.id).fields).toEqual(then);
    expect(svc.tasks.mustGet(t.id).updatedAt).toBe(iso(clock));
    const row = restoreUpdate(t.id)!;
    expect(row.payload).toMatchObject({
      changed: ['fields'],
      fields: {
        Severity: { from: 'high', to: 'low' },
        Tags: { from: ['c'], to: ['a', 'b'] },
        Points: { from: 3, to: null },
      },
      before: { fields: { [sev.id]: opt(sev, 'high'), [tags.id]: [opt(tags, 'c')], [pts.id]: 3 } },
    });
    // A restore is itself undoable: the moment before it comes back.
    tick();
    expect(plain(svc.timeTravel.reconstruct(projectId, beforeAt))).toEqual(beforeRestore);
    expect(svc.timeTravel.board(projectId, at).restore.changes).toBe(0);
  });

  it('an option removed since: undone in the preview; the restore writes the survivors, keeps the choice, lists `fields`', async () => {
    const { projectId, sev, tags, pts, opt } = fieldsProject();
    const t = svc.tasks.create({ projectId, title: 'T', fields: { Severity: 'mid', Tags: ['a', 'b'] } });
    const u = svc.tasks.create({ projectId, title: 'U', fields: { Tags: ['b'] } });
    svc.tasks.delete(u.id);
    tick();
    const at = iso(clock);
    const atState = plain(loadBoardState(db, projectId));
    tick();
    svc.fields.update(sev.id, {
      options: sev.options.filter((o) => o.name !== 'mid').map(({ id, name }) => ({ id, name })),
    });
    svc.fields.update(tags.id, {
      options: tags.options.filter((o) => o.name !== 'b').map(({ id, name }) => ({ id, name })),
    });
    // The removal records the field id and the replaced values of every task that lost one (deleted ones too).
    const removal = svc.activity
      .listForProject(projectId, 50)
      .find(
        (r) => r.type === 'field.updated' && r.payload.fieldId === tags.id && Array.isArray(r.payload.removedOptions),
      )!;
    expect(removal.payload).toMatchObject({
      removedOptions: ['b'],
      detachedTasks: 1,
      before: { values: { [t.id]: [opt(tags, 'a'), opt(tags, 'b')], [u.id]: [opt(tags, 'b')] } },
    });
    svc.tasks.update(t.id, { fields: { Severity: 'high', Tags: ['c'], Points: 5 } });
    tick();

    // The values at the moment name the deleted options.
    expect(plain(svc.timeTravel.reconstruct(projectId, at))).toEqual(atState);
    expect(svc.timeTravel.reconstruct(projectId, at).get(t.id)!.fields).toEqual({
      [sev.id]: opt(sev, 'mid'),
      [tags.id]: [opt(tags, 'a'), opt(tags, 'b')],
    });
    const board = svc.timeTravel.board(projectId, at);
    expect(board.tasks.find((i) => i.id === t.id)!.changedFields).toEqual(['fields']);
    // U (in the trash then and now) lost its option too: listed like a lost label.
    expect(board.restore.unrecoverable).toEqual(
      expect.arrayContaining([
        { taskId: t.id, subtaskId: null, title: 'T', fields: ['fields'] },
        { taskId: u.id, subtaskId: null, title: 'U', fields: ['fields'] },
      ]),
    );
    expect(board.restore.unrecoverableTotal).toBe(2);

    await svc.timeTravel.restore(projectId, at, board.restore.token);
    // Severity keeps its current value (its option at the moment is gone), Tags gets its surviving option back.
    expect(svc.tasks.mustGet(t.id).fields).toEqual({ [sev.id]: opt(sev, 'high'), [tags.id]: [opt(tags, 'a')] });
    expect(restoreUpdate(t.id)!.payload).toMatchObject({
      changed: ['fields'],
      fields: { Tags: { from: ['c'], to: ['a'] }, Points: { from: 5, to: null } },
      before: { fields: { [tags.id]: [opt(tags, 'c')], [pts.id]: 5 } },
    });
    expect(restoreUpdate(t.id)!.payload.fields).not.toHaveProperty('Severity');
    tick();
    const again = svc.timeTravel.board(projectId, at);
    expect(again.restore.changes).toBe(0);
    expect(again.restore.unrecoverable.map((x) => x.fields)).toEqual([['fields'], ['fields']]);
    expect(loadBoardState(db, projectId).get(u.id)!.fields).toEqual({});
  });

  it('makes `fields` unknown for legacy rows (option removal or value change without undo data); the restore skips them', () => {
    const { projectId, sev } = fieldsProject();
    const t = svc.tasks.create({ projectId, title: 'T', fields: { Severity: 'low' } });
    const u = svc.tasks.create({ projectId, title: 'U' });
    const row = (type: UndoRow['type'], taskId: string | null, payload: Record<string, unknown>): UndoRow => ({
      type,
      taskId,
      subtaskId: null,
      agentId: null,
      payload,
    });

    // A current option removal that detached nothing carries `fieldId` and no undo data: nothing to undo.
    const state = loadBoardState(db, projectId);
    undoActivity(state, [
      row('field.updated', null, { fieldId: sev.id, name: 'Severity', changed: ['options'], removedOptions: ['x'] }),
    ]);
    expect(state.get(t.id)!.unknown.size + state.get(u.id)!.unknown.size).toBe(0);
    // A legacy removal (no `fieldId`, no `before.values`): any task may have lost a value.
    undoActivity(state, [
      row('field.updated', null, { name: 'Severity', changed: ['options'], removedOptions: ['x'], detachedTasks: 1 }),
    ]);
    expect([...state.get(t.id)!.unknown]).toEqual(['fields']);
    expect([...state.get(u.id)!.unknown]).toEqual(['fields']);

    // A legacy value change: only that task.
    const other = loadBoardState(db, projectId);
    undoActivity(other, [
      row('task.updated', t.id, { changed: ['fields'], fields: { Severity: { from: null, to: 'low' } } }),
    ]);
    expect([...other.get(t.id)!.unknown]).toEqual(['fields']);
    expect(other.get(u.id)!.unknown.size).toBe(0);
    // A later row with `before.fields` sets that field but does not make the whole set known.
    undoActivity(other, [row('task.updated', t.id, { changed: ['fields'], before: { fields: { [sev.id]: null } } })]);
    expect(other.get(t.id)!.fields).toEqual({});
    expect([...other.get(t.id)!.unknown]).toEqual(['fields']);

    const refs = { milestoneIds: new Set<string>(), agentIds: new Set<string>(), labelIds: new Set<string>() };
    const plan = planRestore(iso(T0), other, loadBoardState(db, projectId), refs);
    expect(plan.changes).toEqual([]);
    expect(plan.unrecoverable).toEqual([{ taskId: t.id, subtaskId: null, title: 'T', fields: ['fields'] }]);
  });

  it('ignores the values of archived and deleted fields (hidden / gone): not shown, not restored', async () => {
    const { projectId, sev, pts, opt } = fieldsProject();
    const area = svc.fields.create(projectId, { name: 'Area', type: 'text' });
    expect(svc.activity.listForProject(projectId, 1)[0]!.payload).toMatchObject({ fieldId: area.id, name: 'Area' });
    const t = svc.tasks.create({ projectId, title: 'T', fields: { Severity: 'low', Points: 1, Area: 'api' } });
    tick();
    const at = iso(clock);
    tick();
    svc.tasks.update(t.id, { fields: { Points: 2, Area: 'web' } });
    svc.fields.update(pts.id, { archived: true });
    svc.fields.update(area.id, { archived: true });
    svc.fields.delete(area.id);
    expect(svc.activity.listForProject(projectId, 1)[0]!).toMatchObject({
      type: 'field.deleted',
      payload: { fieldId: area.id },
    });
    tick();

    expect(svc.timeTravel.reconstruct(projectId, at).get(t.id)!.fields).toEqual({ [sev.id]: opt(sev, 'low') });
    const board = svc.timeTravel.board(projectId, at);
    expect(board.tasks.find((i) => i.id === t.id)).toMatchObject({ change: null, changedFields: [], unknown: [] });
    expect(board.restore.changes).toBe(0);
    // Back from the archive, the value set after the moment is visible again and restorable.
    svc.fields.update(pts.id, { archived: false });
    tick();
    const after = svc.timeTravel.board(projectId, at);
    expect(after.tasks.find((i) => i.id === t.id)!.changedFields).toEqual(['fields']);
    await svc.timeTravel.restore(projectId, at, after.restore.token);
    expect(svc.tasks.mustGet(t.id).fields).toEqual({ [sev.id]: opt(sev, 'low'), [pts.id]: 1 });
  });

  it('a field value edited after the preview changes the token (409)', async () => {
    const { projectId } = fieldsProject();
    const t = svc.tasks.create({ projectId, title: 'T', fields: { Severity: 'low' } });
    tick();
    const at = iso(clock);
    tick();
    svc.tasks.update(t.id, { fields: { Severity: 'high' } });
    tick();
    const preview = svc.timeTravel.board(projectId, at);
    tick();
    // The restore writes Severity back to low either way; the user confirmed overwriting high, not mid.
    svc.tasks.update(t.id, { fields: { Severity: 'mid' } });
    const now = svc.timeTravel.board(projectId, at);
    expect(now.restore.changes).toBe(preview.restore.changes);
    expect(now.restore.token).not.toBe(preview.restore.token);
    await expect(svc.timeTravel.restore(projectId, at, preview.restore.token)).rejects.toThrow(
      /changed since the preview/,
    );
  });
});
