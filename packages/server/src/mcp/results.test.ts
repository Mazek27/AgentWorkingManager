import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from '../services/index.js';
import {
  briefTask,
  briefTaskResult,
  criterionAck,
  linksAck,
  MCP_BRIEF_NOTE_ENTRIES,
  noteAck,
  taskResult,
  trim,
} from './results.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus());
});
afterEach(() => sqlite.close());

const setup = () => {
  const { project, agent } = svc.agents.register({ name: 'alice', project: 'demo' });
  const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s'], criteria: ['c1', 'c2'] });
  return { project, agent, t };
};

describe('briefTask', () => {
  it('keeps the core and drops activity, notes, link lists and older note entries', () => {
    const { agent, t } = setup();
    svc.tasks.claim(t.id, agent.id);
    svc.tasks.update(t.id, { notes: 'scratch' });
    svc.tasks.addLinks(t.id, { files: ['a.ts'], commits: ['abcdef1'] });
    for (let i = 0; i < 8; i++) svc.tasks.addNote(t.id, { text: `n${i}` });
    const detail = svc.tasks.get(t.id);
    const brief = briefTask(trim(detail, []));

    for (const k of ['activity', 'notes', 'files', 'commits', 'commitMeta', 'prSources', 'prStatuses', 'comments']) {
      expect(brief).not.toHaveProperty(k);
    }
    for (const k of ['subtaskActualMinutes', 'effort', 'actualSource', 'position']) expect(brief).not.toHaveProperty(k);
    expect(brief).toMatchObject({
      id: t.id,
      title: 'T',
      status: 'in_progress',
      hasNotes: true,
      assignedAgent: { id: agent.id, name: 'alice' },
      noteEntriesTotal: 8,
      commentsTotal: 0,
    });
    expect(Object.keys(brief.assignedAgent ?? {})).toEqual(['id', 'name']);
    expect(brief.noteEntries.map((e) => e.body)).toEqual(['n3', 'n4', 'n5', 'n6', 'n7']);
    expect(brief.noteEntries).toHaveLength(MCP_BRIEF_NOTE_ENTRIES);
    expect(brief.subtasks).toHaveLength(1);
    expect(brief.criteria.map((c) => c.text)).toEqual(['c1', 'c2']);
    expect(brief).not.toHaveProperty('archivedAt');
    expect(brief).not.toHaveProperty('externalRef');
    expect(JSON.stringify(brief).length).toBeLessThan(JSON.stringify(trim(detail, [])).length);
  });

  it('briefTaskResult keeps the Definition of Done', () => {
    const { t } = setup();
    const dod = [{ id: 'd1', text: 'tests pass' }];
    const r = briefTaskResult(svc.tasks.get(t.id), dod, []);
    expect(r.definitionOfDone).toEqual(dod);
    expect(r).not.toHaveProperty('activity');
    expect(taskResult(svc.tasks.get(t.id), dod, [])).toHaveProperty('activity');
  });
});

describe('acks', () => {
  it('noteAck names the entry, subtaskId only for a subtask entry', () => {
    const { t } = setup();
    const onTask = svc.tasks.addNote(t.id, { text: 'x' }).noteEntries.at(-1);
    if (!onTask) throw new Error('no entry');
    expect(noteAck(onTask)).toEqual({ ok: true, taskId: t.id, noteEntryId: onTask.id });
    const sub = t.subtasks[0];
    if (!sub) throw new Error('no subtask');
    const onSub = svc.tasks.addNote(t.id, { text: 'y', subtaskId: sub.id }).noteEntries.at(-1);
    if (!onSub) throw new Error('no entry');
    expect(noteAck(onSub)).toEqual({ ok: true, taskId: t.id, noteEntryId: onSub.id, subtaskId: sub.id });
  });

  it('linksAck counts added and total links', () => {
    const { t } = setup();
    svc.tasks.addLinks(t.id, { files: ['a.ts'] });
    const r = svc.tasks.addLinks(t.id, { files: ['a.ts', 'b.ts'], prs: ['https://github.com/o/r/pull/1'] });
    expect(linksAck(r)).toEqual({
      ok: true,
      taskId: t.id,
      added: { files: 1, commits: 0, prs: 1 },
      total: { files: 2, commits: 0, prs: 1 },
    });
    const sub = t.subtasks[0];
    if (!sub) throw new Error('no subtask');
    const rs = svc.tasks.addLinks(t.id, { subtaskId: sub.id, commits: ['abcdef1'] });
    expect(linksAck(rs)).toEqual({
      ok: true,
      taskId: t.id,
      subtaskId: sub.id,
      added: { files: 0, commits: 1 },
      total: { files: 0, commits: 1, prs: 1 },
    });
  });

  it('criterionAck carries the lean criterion and criteriaOpen', () => {
    const { t } = setup();
    const c = svc.tasks.get(t.id).criteria[0];
    if (!c) throw new Error('no criterion');
    expect(criterionAck({ ...c, done: true }, 1)).toEqual({
      ok: true,
      taskId: t.id,
      criterion: { id: c.id, text: 'c1', done: true },
      criteriaOpen: 1,
    });
  });
});
