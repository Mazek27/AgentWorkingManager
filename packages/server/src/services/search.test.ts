import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEARCH_MARK_END as E, SEARCH_MARK_START as S, SearchQuery } from '@awm/shared';
import { openDb } from '../db/index.js';
import { ensureVecTable, vecAvailable } from '../db/vec.js';
import { runMigrations } from '../db/migrate.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { KIND_WEIGHTS, PLAIN_SNIPPET_CHARS, RRF_K, createSearchService, ftsQuery, plainSnippet } from './search.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  sqlite.close();
});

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
    expect(ftsQuery('deploy proxy', 'OR')).toBe('"deploy"* OR "proxy"*');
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

describe('search kinds filter and dates', () => {
  it('kinds limits the hits (comma list or array, validated), also drops the exact task hit', () => {
    const { project, actor } = setup();
    const task = svc.tasks.create({ projectId: project.id, title: 'Gecko task' });
    const adr = svc.decisions.create(project.id, { title: 'Gecko rule', decision: 'Keep the gecko' }, actor);
    const msg = svc.messages.post({ projectId: project.id, text: 'gecko spotted' }, actor);
    expect(find('gecko')).toHaveLength(3);
    expect(find('gecko', { kinds: 'decision,message' }).map(docKeyOf).sort()).toEqual([`decision:${adr.id}`, `message:${msg.id}`].sort());
    expect(find('gecko', { kinds: ['task'] }).map(docKeyOf)).toEqual([`task:${task.id}`]);
    expect(SearchQuery.parse({ q: 'x', kinds: ' decision , decision,' }).kinds).toEqual(['decision']);
    expect(SearchQuery.parse({ q: 'x', kinds: '' }).kinds).toBeUndefined();
    expect(SearchQuery.safeParse({ q: 'x', kinds: 'decision,bogus' }).success).toBe(false);
    const key = svc.tasks.get(task.id).key!;
    expect(find(key).map(docKeyOf)).toEqual([`task:${task.id}`]);
    expect(find(key, { kinds: 'decision' })).toEqual([]);
  });

  it('every hit carries its source date; fts results say mode fts and have no score', () => {
    const { project, actor } = setup();
    const task = svc.tasks.create({ projectId: project.id, title: 'Dated marmot', subtasks: ['marmot step'] });
    svc.noteEntries.add(task.id, { text: 'marmot note' }, actor);
    svc.messages.post({ projectId: project.id, text: 'marmot message' }, actor);
    svc.decisions.create(project.id, { title: 'Marmot rule', decision: 'marmot' }, actor);
    svc.documents.attach(task.id, { name: 'marmot.md', content: 'marmot doc' }, actor);
    svc.projects.setNotes(project.id, { text: 'marmot convention' });
    const res = svc.search.search(SearchQuery.parse({ q: 'marmot' }));
    expect(res.mode).toBe('fts');
    expect(new Set(res.results.map((h) => h.kind))).toEqual(new Set(['task', 'subtask', 'note', 'message', 'decision', 'document', 'project_notes']));
    for (const h of res.results) {
      expect(h.date, h.kind).toMatch(/^\d{4}-\d\d-\d\dT/);
      expect(h.score).toBeUndefined();
    }
  });
});

describe('plainSnippet', () => {
  it('collapses whitespace and cuts long text at a word', () => {
    expect(plainSnippet('  a\n\n b  ')).toBe('a b');
    const long = 'word '.repeat(100);
    const cut = plainSnippet(long);
    expect(cut.endsWith('word…')).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(PLAIN_SNIPPET_CHARS + 1);
  });
});

describe('hybrid search', () => {
  const DIMS = 4;
  const v = (...xs: number[]) => new Float32Array(xs);
  const putVec = (kind: string, refId: string, vec: Float32Array) =>
    sqlite.prepare('INSERT INTO search_vec (doc_id, embedding) VALUES (?, ?)').run(`${kind}:${refId}`, Buffer.from(vec.buffer));
  const stubQuery = (vec: Float32Array | null) => vi.spyOn(svc.embeddings, 'embedQuery').mockResolvedValue(vec);
  const hybrid = (q: string, extra: Record<string, unknown> = {}, visible?: Set<string>) =>
    svc.search.searchHybrid(SearchQuery.parse({ q, mode: 'hybrid', ...extra }), visible);

  beforeEach(() => {
    expect(ensureVecTable(sqlite, DIMS)).toBe(true);
  });

  it('fuses bm25 and KNN with RRF: a doc found by both ranks first, KNN-only hits get a plain snippet', async () => {
    const { project } = setup();
    const both = svc.tasks.create({ projectId: project.id, title: 'Rollout plan', description: 'blue green rollout' });
    const ftsOnly = svc.tasks.create({ projectId: project.id, title: 'Rollout notes' });
    const knnOnly = svc.tasks.create({ projectId: project.id, title: 'Zero downtime', description: 'Drain the old colour\n\nthen switch the proxy' });
    putVec('task', knnOnly.id, v(1, 0, 0, 0));
    putVec('task', both.id, v(0.9, 0.1, 0, 0));
    const embed = stubQuery(v(1, 0, 0, 0));

    const res = await hybrid('rollout');
    expect(embed).toHaveBeenCalledWith('rollout');
    expect(res.mode).toBe('hybrid');
    const ids = res.results.map((h) => h.id);
    const ftsRank = svc.search.search(SearchQuery.parse({ q: 'rollout' })).results.findIndex((h) => h.id === both.id) + 1;
    expect(ids[0]).toBe(both.id); // FTS rank 1 or 2 + KNN rank 2 beats one ranking alone
    expect(new Set(ids)).toEqual(new Set([both.id, ftsOnly.id, knnOnly.id]));
    const first = res.results[0]!;
    expect(first.title).toBe(`${S}Rollout${E} plan`);
    expect(first.score).toBeCloseTo(KIND_WEIGHTS.task * (1 / (RRF_K + ftsRank) + 1 / (RRF_K + 2)));
    const plain = res.results.find((h) => h.id === knnOnly.id)!;
    expect(plain).toMatchObject({ kind: 'task', title: 'Zero downtime', snippet: 'Drain the old colour then switch the proxy' });
    expect(plain.date).toMatch(/^\d{4}-/);
    const scores = res.results.map((h) => h.score!);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it('kind weights: a decision outranks a message one KNN rank above it', async () => {
    const { project, actor } = setup();
    const msg = svc.messages.post({ projectId: project.id, text: 'chatter about storage engines' }, actor);
    const adr = svc.decisions.create(project.id, { title: 'Pick SQLite', decision: 'Embedded database' }, actor);
    putVec('message', msg.id, v(1, 0, 0, 0));
    putVec('decision', adr.id, v(0.8, 0.2, 0, 0));
    stubQuery(v(1, 0, 0, 0));
    const res = await hybrid('which persistence layer');
    expect(res.results.map((h) => `${h.kind}:${h.id}`)).toEqual([`decision:${adr.id}`, `message:${msg.id}`]);
    expect(res.results[0]!.score).toBeCloseTo(KIND_WEIGHTS.decision / (RRF_K + 2));
    expect(res.results[1]!.score).toBeCloseTo(KIND_WEIGHTS.message / (RRF_K + 1));
  });

  it('keeps the exact key hit first and applies kinds, projectId, visibility and deletion to KNN hits', async () => {
    const { project } = setup();
    const { project: other } = svc.agents.register({ name: 'bob', project: 'other' });
    const mine = svc.tasks.create({ projectId: project.id, title: 'Mine', subtasks: ['my step'] });
    const theirs = svc.tasks.create({ projectId: other.id, title: 'Theirs' });
    const gone = svc.tasks.create({ projectId: project.id, title: 'Gone' });
    const stepId = svc.tasks.get(mine.id).subtasks[0]!.id;
    putVec('task', theirs.id, v(1, 0, 0, 0));
    putVec('task', gone.id, v(1, 0, 0, 0.01));
    putVec('subtask', stepId, v(0.9, 0.1, 0, 0));
    putVec('task', mine.id, v(0.5, 0.5, 0, 0));
    svc.tasks.delete(gone.id);
    stubQuery(v(1, 0, 0, 0));

    const all = await hybrid('semantic');
    expect(all.results.map((h) => h.id)).toEqual([theirs.id, stepId, mine.id]);
    const visible = await hybrid('semantic', {}, new Set([project.id]));
    expect(visible.results.map((h) => h.id)).toEqual([stepId, mine.id]);
    expect((await hybrid('semantic', { projectId: other.id })).results.map((h) => h.id)).toEqual([theirs.id]);
    expect((await hybrid('semantic', { kinds: 'subtask' })).results.map((h) => h.id)).toEqual([stepId]);
    const key = svc.tasks.get(mine.id).key!;
    const exact = await hybrid(key);
    expect(exact.results[0]).toMatchObject({ kind: 'task', id: mine.id });
    expect(exact.results[0]!.score).toBeUndefined();
    expect(exact.results.filter((h) => h.id === mine.id && h.kind === 'task')).toHaveLength(1);
    expect((await hybrid(key, { limit: 1 })).results).toHaveLength(1);
  });

  it('falls back to fts when there is no usable query vector, and never throws', async () => {
    const { project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'Fallback badger' });
    putVec('task', t.id, v(1, 0, 0, 0));
    const fts = svc.search.search(SearchQuery.parse({ q: 'badger' }));

    const embed = stubQuery(null);
    expect(await hybrid('badger')).toEqual(fts);
    embed.mockResolvedValue(v(1, 0, 0)); // wrong dimension
    expect((await hybrid('badger')).mode).toBe('fts');
    embed.mockRejectedValue(new Error('boom'));
    expect((await hybrid('badger')).mode).toBe('fts');
    // A failing KNN query (search_vec dropped behind this connection's back) falls back too.
    embed.mockResolvedValue(v(1, 0, 0, 0));
    sqlite.exec('DROP TABLE search_vec');
    expect(await hybrid('badger')).toEqual(fts);
    // No embedder at all.
    const bare = createSearchService({ db: { $client: sqlite } } as unknown as Parameters<typeof createSearchService>[0]);
    expect((await bare.searchHybrid(SearchQuery.parse({ q: 'badger', mode: 'hybrid' }))).mode).toBe('fts');
  });

  it('falls back to fts without calling the embedder when sqlite-vec is not loaded', async () => {
    sqlite.close();
    vi.stubEnv('AWM_EMBED', 'off');
    const opened = openDb(':memory:');
    sqlite = opened.sqlite;
    svc = createServices(opened.db, new EventBus());
    expect(vecAvailable(sqlite)).toBe(false);
    const { project } = setup();
    svc.tasks.create({ projectId: project.id, title: 'Plain otter' });
    const embed = stubQuery(v(1, 0, 0, 0));
    const res = await hybrid('otter');
    expect(res.mode).toBe('fts');
    expect(res.results).toHaveLength(1);
    expect(embed).not.toHaveBeenCalled();
  });
});

function docKeyOf(h: { kind: string; id: string }) {
  return `${h.kind}:${h.id}`;
}
