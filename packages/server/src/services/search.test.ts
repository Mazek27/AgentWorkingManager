import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SEARCH_MARK_END as E, SEARCH_MARK_START as S, SearchQuery } from '@awm/shared';
import { openDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { ftsQuery } from './search.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus());
});

afterEach(() => sqlite.close());

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  return { agent, project, actor: { agentId: agent.id } };
};
const find = (q: string, extra: Record<string, unknown> = {}) => svc.search.search(SearchQuery.parse({ q, ...extra })).results;
const kinds = (q: string) => find(q).map((h) => `${h.kind}:${h.id}`);
const docCount = () => (sqlite.prepare('SELECT count(*) AS n FROM search_docs').get() as { n: number }).n;

describe('ftsQuery', () => {
  it('turns words into quoted prefixes and neutralises FTS5 syntax', () => {
    expect(ftsQuery('deploy proxy')).toBe('"deploy"* "proxy"*');
    expect(ftsQuery('a OR "b" -c NEAR(x)')).toBe('"a"* "OR"* "b"* "-c"* "NEAR(x)"*');
    expect(ftsQuery('  - * " ')).toBeNull();
  });
});

describe('search service', () => {
  it('finds tasks by title, description and notes, marks the matches and ranks title hits first', () => {
    const { project } = setup();
    const inBody = svc.tasks.create({ projectId: project.id, title: 'Unrelated', description: 'The blue/green proxy drains' });
    const inTitle = svc.tasks.create({ projectId: project.id, title: 'Caddy proxy in front' });
    const inNotes = svc.tasks.create({ projectId: project.id, title: 'Other' });
    svc.tasks.update(inNotes.id, { notes: 'proxy notes here' });
    const hits = find('proxy');
    expect(hits.map((h) => h.id)).toEqual([inTitle.id, expect.any(String), expect.any(String)]);
    expect(new Set(hits.map((h) => h.id))).toEqual(new Set([inTitle.id, inBody.id, inNotes.id]));
    expect(hits[0]).toMatchObject({
      kind: 'task',
      projectId: project.id,
      projectName: 'demo',
      taskId: inTitle.id,
      taskTitle: 'Caddy proxy in front',
      taskStatus: 'todo',
      archived: false,
      title: `Caddy ${S}proxy${E} in front`,
      fromName: null,
    });
    expect(hits.find((h) => h.id === inBody.id)!.snippet).toBe(`The blue/green ${S}proxy${E} drains`);
    svc.tasks.update(inTitle.id, { description: 'nothing relevant here' });
    expect(find('proxy')[0]).toMatchObject({ id: inTitle.id, snippet: '' }); // only the title matched
  });

  it('matches word prefixes, all words, and Polish text without diacritics', () => {
    const { project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'Paleta poleceń z wyszukiwaniem' });
    svc.tasks.create({ projectId: project.id, title: 'Paleta kolorów' });
    expect(kinds('polecen')).toEqual([`task:${t.id}`]);
    expect(kinds('pal wysz')).toEqual([`task:${t.id}`]);
    expect(find('pal')).toHaveLength(2);
  });

  it('indexes handoffs, subtasks, note entries, messages and project notes, and follows updates', () => {
    const { project, actor } = setup();
    const task = svc.tasks.create({ projectId: project.id, title: 'Parent', subtasks: ['Write the zebra step'] });
    const subtaskId = svc.tasks.get(task.id).subtasks[0]!.id;
    svc.tasks.update(task.id, { summary: { changed: 'Shipped the walrus', files: [], remaining: 'Check the narwhal' } }, actor);
    const note = svc.noteEntries.add(task.id, { text: 'Seen an okapi' }, actor);
    const msg = svc.messages.post({ projectId: project.id, text: 'Deploying the quokka' }, actor);
    svc.projects.setNotes(project.id, { text: 'Convention: the axolotl rule' });

    expect(kinds('zebra')).toEqual([`subtask:${subtaskId}`]);
    expect(find('zebra')[0]).toMatchObject({ taskId: task.id, taskTitle: 'Parent', title: `Write the ${S}zebra${E} step` });
    expect(kinds('walrus')).toEqual([`handoff:${task.id}`]);
    expect(kinds('narwhal')).toEqual([`handoff:${task.id}`]);
    expect(kinds('okapi')).toEqual([`note:${note.id}`]);
    expect(find('quokka')[0]).toMatchObject({ kind: 'message', id: msg.id, taskId: null, fromName: 'alice' });
    expect(find('axolotl')[0]).toMatchObject({ kind: 'project_notes', id: project.id, taskId: null });

    svc.subtasks.update(subtaskId, { title: 'Write the yak step' }, actor);
    expect(kinds('zebra')).toEqual([]);
    expect(kinds('yak')).toEqual([`subtask:${subtaskId}`]);
    svc.tasks.update(task.id, { summary: null });
    expect(kinds('walrus')).toEqual([]);
    svc.projects.setNotes(project.id, { text: '' });
    expect(kinds('axolotl')).toEqual([]);
  });

  it('finds task comments with the author, and drops them after a soft delete', () => {
    const { project, actor } = setup();
    const task = svc.tasks.create({ projectId: project.id, title: 'Parent' });
    const { comment } = svc.comments.add(task.id, { body: 'Spotted a capybara' }, actor);
    expect(find('capybara')[0]).toMatchObject({ kind: 'comment', id: comment.id, taskId: task.id, fromName: 'alice' });
    svc.comments.remove(comment.id, actor);
    expect(find('capybara')).toEqual([]);
  });

  it('leaves out deleted tasks and subtasks until they are restored, and drops purged rows from the index', () => {
    const { project, actor } = setup();
    const task = svc.tasks.create({ projectId: project.id, title: 'Gone pelican', subtasks: ['pelican step'] });
    svc.noteEntries.add(task.id, { text: 'pelican note' }, actor);
    const other = svc.tasks.create({ projectId: project.id, title: 'Keeper', subtasks: ['lone pelican subtask'] });
    const otherSub = svc.tasks.get(other.id).subtasks[0]!.id;
    expect(find('pelican')).toHaveLength(4);
    svc.tasks.delete(task.id);
    svc.subtasks.delete(otherSub);
    expect(find('pelican')).toEqual([]);
    svc.tasks.restore(task.id);
    expect(find('pelican')).toHaveLength(3);
    svc.tasks.delete(task.id);
    const before = docCount();
    svc.trash.purge();
    expect(docCount()).toBe(before - 4); // the task, its subtask, its note entry, and the other task's deleted subtask
  });

  it('indexes decisions and task documents, follows updates and deletes, and backfills old rows', () => {
    const { project, actor } = setup();
    const task = svc.tasks.create({ projectId: project.id, title: 'Owner', subtasks: ['step'] });
    const adr = svc.decisions.create(project.id, { title: 'Use SQLite', decision: 'Pick the lemur store', context: 'Because ocelot' }, actor);
    const doc = svc.documents.attach(task.id, { name: 'plan.md', content: 'Phase one: the capybara' }, actor);
    expect(find('lemur')[0]).toMatchObject({ kind: 'decision', id: adr.id, taskId: null, title: `ADR-${adr.number} Use SQLite` });
    expect(kinds('ocelot')).toEqual([`decision:${adr.id}`]);
    expect(find('capybara')[0]).toMatchObject({ kind: 'document', id: doc.id, taskId: task.id, taskTitle: 'Owner', title: 'plan.md' });
    svc.documents.attach(task.id, { name: 'plan.md', content: 'Phase two: the tapir' }, actor);
    expect(kinds('capybara')).toEqual([]);
    expect(kinds('tapir')).toEqual([`document:${doc.id}`]);
    expect(kinds('plan')).toEqual([`document:${doc.id}`]);

    sqlite.exec("DELETE FROM search_docs WHERE kind IN ('decision', 'document')");
    expect(kinds('tapir')).toEqual([]);
    const migration = sqlite.prepare("SELECT id FROM _migrations WHERE id LIKE '%_search_decisions_documents'").pluck().get() as string;
    sqlite.prepare('DELETE FROM _migrations WHERE id = ?').run(migration);
    expect(runMigrations(sqlite)).toEqual([migration]);
    expect(kinds('lemur')).toEqual([`decision:${adr.id}`]);
    expect(kinds('tapir')).toEqual([`document:${doc.id}`]);

    svc.tasks.delete(task.id);
    expect(kinds('tapir')).toEqual([]);
    svc.tasks.restore(task.id);
    expect(kinds('tapir')).toEqual([`document:${doc.id}`]);
    svc.documents.delete(doc.id, actor);
    expect(kinds('tapir')).toEqual([]);
  });

  it('a task id finds that task first, filters by project and caps at limit', () => {
    const { project } = setup();
    const { project: other } = svc.agents.register({ name: 'bob', project: 'other' });
    const a = svc.tasks.create({ projectId: project.id, title: 'heron one' });
    svc.tasks.create({ projectId: other.id, title: 'heron two' });
    expect(kinds(a.id)).toEqual([`task:${a.id}`]);
    expect(kinds(`#${a.id}`)).toEqual([`task:${a.id}`]);
    expect(find('heron')).toHaveLength(2);
    expect(find('heron', { projectId: other.id }).map((h) => h.projectName)).toEqual(['other']);
    expect(find('heron', { limit: 1 })).toHaveLength(1);
    expect(find('"')).toEqual([]);
  });

  it('the migration backfills rows written before it, and a corrupt summary does not break task writes', () => {
    const { project } = setup();
    const task = svc.tasks.create({ projectId: project.id, title: 'Backfilled ibis', subtasks: ['ibis step'] });
    sqlite.prepare("UPDATE tasks SET summary = '{not json' WHERE id = ?").run(task.id);
    sqlite.exec('DELETE FROM search_docs');
    expect(find('ibis')).toEqual([]);
    const migration = sqlite.prepare("SELECT id FROM _migrations WHERE id LIKE '%_search_index'").pluck().get() as string;
    sqlite.prepare('DELETE FROM _migrations WHERE id = ?').run(migration);
    expect(runMigrations(sqlite)).toEqual([migration]); // IF NOT EXISTS DDL, then the backfill
    expect(kinds('ibis').sort()).toEqual([`subtask:${svc.tasks.get(task.id).subtasks[0]!.id}`, `task:${task.id}`].sort());
    svc.tasks.update(task.id, { title: 'Renamed ibis' });
    expect(find('renamed')).toHaveLength(1);
  });
});
