import type { ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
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

const FULL = 'abcdef1234567890abcdef1234567890abcdef12';
const mk = () => {
  const { project } = svc.agents.register({ name: 'alice', project: 'demo' });
  const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s1'] });
  return { project, t };
};

describe('commit metadata on add_links', () => {
  it('stores and returns it on TaskDetail; committedAt is normalised, missing fields are null', () => {
    const { t } = mk();
    svc.tasks.addLinks(t.id, {
      commits: ['ABCDEF1'],
      commitMeta: [{ sha: 'ABCDEF1', subject: 'Fix it', committedAt: '2026-03-01T12:00:00+02:00' }],
    });
    expect(svc.tasks.mustGet(t.id).commitMeta).toEqual([
      expect.objectContaining({
        sha: 'abcdef1',
        subject: 'Fix it',
        author: null,
        authorLogin: null,
        committedAt: '2026-03-01T10:00:00.000Z',
        source: 'manual',
        error: null,
      }),
    ]);
  });

  it('keys a prefix by the longer stored sha', () => {
    const { t } = mk();
    svc.tasks.addLinks(t.id, { commits: ['abcdef1'] });
    svc.tasks.addLinks(t.id, { commits: [FULL], commitMeta: [{ sha: 'abcdef1', subject: 's' }] });
    expect(svc.tasks.mustGet(t.id).commitMeta.map((m) => m.sha)).toEqual([FULL]);
  });

  it('is stored when every commit was a duplicate: task.changed, no activity row', () => {
    const { t } = mk();
    svc.tasks.addLinks(t.id, { commits: ['abcdef1'] });
    const before = svc.tasks.mustGet(t.id).activity.length;
    events.length = 0;
    svc.tasks.addLinks(t.id, { commits: ['abcdef1'], commitMeta: [{ sha: 'abcdef1', subject: 'x' }] });
    const d = svc.tasks.mustGet(t.id);
    expect(d.commitMeta).toHaveLength(1);
    expect(d.activity.length).toBe(before);
    expect(events.some((e) => e.type === 'task.changed')).toBe(true);
  });

  it('precedence: manual never overwrites plugin, plugin overwrites manual', () => {
    const { t } = mk();
    const meta = (subject: string) => ({ commits: ['abcdef1'], commitMeta: [{ sha: 'abcdef1', subject }] });
    svc.tasks.addLinks(t.id, meta('manual 1'));
    svc.tasks.addLinks(t.id, meta('plugin'), undefined, { commitMetaSource: 'plugin' });
    expect(svc.tasks.mustGet(t.id).commitMeta[0]).toMatchObject({ subject: 'plugin', source: 'plugin' });
    svc.tasks.addLinks(t.id, meta('manual 2'));
    expect(svc.tasks.mustGet(t.id).commitMeta[0]).toMatchObject({ subject: 'plugin', source: 'plugin' });
  });

  it('a subtask commit appears in the task commitMeta', () => {
    const { t } = mk();
    svc.tasks.addLinks(t.id, {
      subtaskId: t.subtasks[0]!.id,
      commits: ['1234567'],
      commitMeta: [{ sha: '1234567', subject: 'sub' }],
    });
    expect(svc.tasks.mustGet(t.id).commitMeta).toEqual([expect.objectContaining({ sha: '1234567', subject: 'sub' })]);
  });
});
