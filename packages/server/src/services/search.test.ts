import { SEARCH_MARK_END as E, SEARCH_MARK_START as S, SearchQuery } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { ensureVecTable, vecAvailable } from '../db/vec.js';
import { EventBus } from '../events.js';
import { restoreEmbeddingTables } from '../testing/embeddings-schema.js';
import { createServices, type Services } from './index.js';
import {
  createSearchService,
  ftsQuery,
  KIND_WEIGHTS,
  PLAIN_SNIPPET_CHARS,
  plainSnippet,
  RRF_K,
  SEMANTIC_FAR_WEIGHT,
  SEMANTIC_NEAR_RATIO,
  SHORT_KNN_ONLY_CHARS,
  SHORT_KNN_ONLY_WEIGHT,
} from './search.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  restoreEmbeddingTables(sqlite);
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
const find = (q: string, extra: Record<string, unknown> = {}) =>
  svc.search.search(SearchQuery.parse({ q, ...extra })).results;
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
  it('hits carry the alert data of their task (open questions, orphaned, due date, assignee); taskless hits carry none', async () => {
    const { project, agent, actor } = setup();
    const t = svc.tasks.create({
      projectId: project.id,
      title: 'Narwhalquest',
      dueDate: '2026-01-02',
      subtasks: ['narwhalquest step'],
    });
    svc.tasks.update(t.id, { status: 'in_progress', assignedAgentId: agent.id });
    svc.questions.ask(t.id, { question: 'Which narwhalquest?' }, actor);
    svc.messages.post({ projectId: project.id, text: 'narwhalquest chatter' }, actor);
    sqlite.prepare('UPDATE agents SET stale_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', agent.id);
    const expected = {
      openQuestions: 1,
      orphaned: true,
      dueDate: '2026-01-02',
      assignedAgent: {
        id: agent.id,
        name: 'alice',
        lastSeenAt: expect.any(String),
        staleAt: '2026-01-01T00:00:00.000Z',
      },
    };
    const check = (hits: ReturnType<typeof find>) => {
      expect(hits.find((h) => h.kind === 'task')).toMatchObject(expected);
      expect(hits.find((h) => h.kind === 'subtask')).toMatchObject(expected);
      const msg = hits.find((h) => h.kind === 'message')!;
      for (const k of ['openQuestions', 'orphaned', 'dueDate', 'assignedAgent'] as const)
        expect(msg[k]).toBeUndefined();
    };
    check(find('narwhalquest'));
    expect(find(t.id)[0]).toMatchObject(expected);
    vi.spyOn(svc.embeddings, 'embedQuery').mockResolvedValue(null);
    check((await svc.search.searchHybrid(SearchQuery.parse({ q: 'narwhalquest' }))).results);
  });

  it('ANDs the words by default; anyWord (and the hybrid anyWordFallback) match any word', async () => {
    const { project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'Quibblefrax importer' });
    const q = SearchQuery.parse({ q: 'quibblefrax importer unrelated words from a long description' });
    expect(svc.search.search(q).results).toEqual([]);
    expect(svc.search.search(q, '*', { anyWord: true }).results.map((h) => h.id)).toEqual([t.id]);
    vi.spyOn(svc.embeddings, 'embedQuery').mockResolvedValue(null);
    expect((await svc.search.searchHybrid(q)).results).toEqual([]);
    const any = await svc.search.searchHybrid(q, '*', { anyWordFallback: true });
    expect(any.mode).toBe('fts');
    expect(any.results.map((h) => h.id)).toEqual([t.id]);
  });

  it('finds tasks by title, description and notes, marks the matches and ranks title hits first', () => {
    const { project } = setup();
    const inBody = svc.tasks.create({
      projectId: project.id,
      title: 'Unrelated',
      description: 'The blue/green proxy drains',
    });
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
    svc.tasks.update(
      task.id,
      { summary: { changed: 'Shipped the walrus', files: [], remaining: 'Check the narwhal' } },
      actor,
    );
    const note = svc.noteEntries.add(task.id, { text: 'Seen an okapi' }, actor);
    const msg = svc.messages.post({ projectId: project.id, text: 'Deploying the quokka' }, actor);
    svc.projects.setNotes(project.id, { text: 'Convention: the axolotl rule' });

    expect(kinds('zebra')).toEqual([`subtask:${subtaskId}`]);
    expect(find('zebra')[0]).toMatchObject({
      taskId: task.id,
      taskTitle: 'Parent',
      title: `Write the ${S}zebra${E} step`,
    });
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
    const adr = svc.decisions.create(
      project.id,
      { title: 'Use SQLite', decision: 'Pick the lemur store', context: 'Because ocelot' },
      actor,
    );
    const doc = svc.documents.attach(task.id, { name: 'plan.md', content: 'Phase one: the capybara' }, actor);
    expect(find('lemur')[0]).toMatchObject({
      kind: 'decision',
      id: adr.id,
      taskId: null,
      title: `ADR-${adr.number} Use SQLite`,
    });
    expect(kinds('ocelot')).toEqual([`decision:${adr.id}`]);
    expect(find('capybara')[0]).toMatchObject({
      kind: 'document',
      id: doc.id,
      taskId: task.id,
      taskTitle: 'Owner',
      title: 'plan.md',
    });
    svc.documents.attach(task.id, { name: 'plan.md', content: 'Phase two: the tapir' }, actor);
    expect(kinds('capybara')).toEqual([]);
    expect(kinds('tapir')).toEqual([`document:${doc.id}`]);
    expect(kinds('plan')).toEqual([`document:${doc.id}`]);

    sqlite.exec("DELETE FROM search_docs WHERE kind IN ('decision', 'document')");
    expect(kinds('tapir')).toEqual([]);
    const migration = sqlite
      .prepare("SELECT id FROM _migrations WHERE id LIKE '%_search_decisions_documents'")
      .pluck()
      .get() as string;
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
    const migration = sqlite
      .prepare("SELECT id FROM _migrations WHERE id LIKE '%_search_index'")
      .pluck()
      .get() as string;
    sqlite.prepare('DELETE FROM _migrations WHERE id = ?').run(migration);
    expect(runMigrations(sqlite)).toEqual([migration]); // IF NOT EXISTS DDL, then the backfill
    expect(kinds('ibis').sort()).toEqual(
      [`subtask:${svc.tasks.get(task.id).subtasks[0]!.id}`, `task:${task.id}`].sort(),
    );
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
    expect(find('gecko', { kinds: 'decision,message' }).map(docKeyOf).sort()).toEqual(
      [`decision:${adr.id}`, `message:${msg.id}`].sort(),
    );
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
    expect(new Set(res.results.map((h) => h.kind))).toEqual(
      new Set(['task', 'subtask', 'note', 'message', 'decision', 'document', 'project_notes']),
    );
    for (const h of res.results) {
      expect(h.date, h.kind).toMatch(/^\d{4}-\d\d-\d\dT/);
      expect(h.score).toBeUndefined();
      expect(h.cosine).toBeUndefined();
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
    sqlite
      .prepare('INSERT INTO search_vec (doc_id, embedding) VALUES (?, ?)')
      .run(`${kind}:${refId}`, Buffer.from(vec.buffer));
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
    const knnOnly = svc.tasks.create({
      projectId: project.id,
      title: 'Zero downtime',
      description: 'Drain the old colour\n\nthen switch the proxy',
    });
    putVec('task', knnOnly.id, v(1, 0, 0, 0));
    putVec('task', both.id, v(0.9, 0.1, 0, 0));
    const embed = stubQuery(v(1, 0, 0, 0));

    const res = await hybrid('rollout');
    expect(embed).toHaveBeenCalledWith('rollout');
    expect(res.mode).toBe('hybrid');
    const ids = res.results.map((h) => h.id);
    const ftsRank =
      svc.search.search(SearchQuery.parse({ q: 'rollout' })).results.findIndex((h) => h.id === both.id) + 1;
    expect(ids[0]).toBe(both.id); // FTS rank 1 or 2 + KNN rank 2 beats one ranking alone
    expect(new Set(ids)).toEqual(new Set([both.id, ftsOnly.id, knnOnly.id]));
    const first = res.results[0]!;
    expect(first.title).toBe(`${S}Rollout${E} plan`);
    expect(first.score).toBeCloseTo(KIND_WEIGHTS.task * (1 / (RRF_K + ftsRank) + 1 / (RRF_K + 2)));
    const plain = res.results.find((h) => h.id === knnOnly.id)!;
    expect(plain).toMatchObject({
      kind: 'task',
      title: 'Zero downtime',
      snippet: 'Drain the old colour then switch the proxy',
    });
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
    // Both are short and found only by the vectors: the same SHORT_KNN_ONLY_WEIGHT on each.
    expect(res.results[0]!.score).toBeCloseTo((KIND_WEIGHTS.decision * SHORT_KNN_ONLY_WEIGHT) / (RRF_K + 2));
    expect(res.results[1]!.score).toBeCloseTo((KIND_WEIGHTS.message * SHORT_KNN_ONLY_WEIGHT) / (RRF_K + 1));
  });

  it('semantic gate: a one-word match far from the query falls below the KNN-1 doc; all-word and unembedded matches do not', async () => {
    const { project, actor } = setup();
    const host = svc.tasks.create({ projectId: project.id, title: 'Ideas' });
    // No query word; long, so the short KNN-only factor leaves it alone (this test is about the gate).
    const answer = svc.noteEntries.add(
      host.id,
      {
        text: 'Global lookup over all boards: one shared index for all workspaces, ranked together, so an agent gets a decision or a handoff wherever it was written, with no need to open each board in turn',
      },
      actor,
    );
    const shipped = svc.tasks.create({ projectId: project.id, title: 'Release checklist' });
    svc.tasks.update(shipped.id, { summary: { changed: 'Renamed the project', files: [], remaining: '' } }, actor); // "project" only
    const literal = svc.tasks.create({ projectId: project.id, title: 'Find text across every project' }); // every word
    const chatter = svc.messages.post({ projectId: project.id, text: 'project kickoff on Monday' }, actor); // no vector
    putVec('note', answer.id, v(1, 0, 0, 1)); // cosine 1: KNN rank 1
    putVec('handoff', shipped.id, v(0, 1, 0, 1)); // cosine 0.5 < SEMANTIC_NEAR_RATIO: far
    putVec('task', literal.id, v(0, 0, 1, 1)); // cosine 0.5 too, but it holds every word
    stubQuery(v(1, 0, 0, 1));
    expect(0.5).toBeLessThan(SEMANTIC_NEAR_RATIO);

    const res = await hybrid('find text across every project');
    const at = (kind: string, id: string) => res.results.findIndex((h) => h.kind === kind && h.id === id);
    const [lit, note, handoff, msg] = [
      at('task', literal.id),
      at('note', answer.id),
      at('handoff', shipped.id),
      at('message', chatter.id),
    ];
    expect(lit).toBe(0); // bm25 rank 1 + KNN, unpenalised
    expect(note).toBe(1);
    expect(handoff).toBeGreaterThan(note);
    const score = (i: number) => res.results[i]!.score!;
    expect(score(handoff) / SEMANTIC_FAR_WEIGHT).toBeGreaterThan(score(note)); // without the gate it would rank above the answer
    expect(score(msg)).toBeGreaterThan((KIND_WEIGHTS.message * SEMANTIC_FAR_WEIGHT) / (RRF_K + 1)); // unknown vector: not far
    // Each hit with a vector carries its query cosine (KNN and bm25 candidates alike); the unembedded one has none.
    const cos = (i: number) => res.results[i]!.cosine;
    expect(cos(note)).toBeCloseTo(1);
    expect(cos(handoff)).toBeCloseTo(0.5);
    expect(cos(lit)).toBeCloseTo(0.5);
    expect(cos(msg)).toBeUndefined();
    const known = res.results.map((h) => h.cosine).filter((c): c is number => typeof c === 'number');
    for (const c of known) expect(Math.abs(c)).toBeLessThanOrEqual(1 + 1e-6);
    expect(Math.max(...known)).toBe(cos(note)); // the target is the nearest
    const scores = res.results.map((h) => h.score!);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it('semantic gate calibration (AWM-397): a relevant long handoff at 0.86 x the best cosine is near, 0.75 x is far', async () => {
    // Live bge-m3: relevant long docs reach down to ~0.86 x best. Raising SEMANTIC_NEAR_RATIO above that fails this test.
    const { project, actor } = setup();
    const at = (c: number) => v(c, Math.sqrt(1 - c * c), 0, 0); // cosine c to the query (1, 0, 0, 0)
    const BEST = 0.65; // real top-50 candidates sit at 0.39-0.69
    const host = svc.tasks.create({ projectId: project.id, title: 'Ideas' });
    // No query word, best cosine; long, so the short KNN-only factor leaves it alone (this test is about the gate).
    const top = svc.noteEntries.add(
      host.id,
      {
        text: 'A note without the words of the query that still sits at the best cosine: it explains how secrets are kept, who may read them, and how an expired credential gets replaced in place',
      },
      actor,
    );
    const long = svc.tasks.create({ projectId: project.id, title: 'Credentials' });
    svc.tasks.update(
      long.id,
      {
        summary: {
          changed: 'Added the rotation job for API tokens, a schedule, audit entries and docs',
          files: [],
          remaining: '',
        },
      },
      actor,
    );
    const noise = svc.tasks.create({ projectId: project.id, title: 'Infra' });
    svc.tasks.update(noise.id, { summary: { changed: 'Vault upgrade', files: [], remaining: '' } }, actor);
    putVec('note', top.id, at(BEST));
    putVec('handoff', long.id, at(0.86 * BEST)); // one query word, 0.86 x best: near
    putVec('handoff', noise.id, at(0.75 * BEST)); // one query word, 0.75 x best: far
    stubQuery(v(1, 0, 0, 0));
    expect(0.86).toBeGreaterThanOrEqual(SEMANTIC_NEAR_RATIO);
    expect(0.75).toBeLessThan(SEMANTIC_NEAR_RATIO);

    const res = await hybrid('vault rotation');
    expect(res.results.map(docKeyOf)).toEqual([`handoff:${long.id}`, `note:${top.id}`, `handoff:${noise.id}`]);
    const [near, , far] = res.results;
    expect(near!.cosine! / BEST).toBeCloseTo(0.86, 3);
    expect(far!.cosine! / BEST).toBeCloseTo(0.75, 3);
    // Both handoffs are bm25 rank 1 or 2 and KNN rank 2 or 3: unpenalised >= 2 / (k + 3), far <= 0.25 x 2 / (k + 1).
    expect(near!.score!).toBeGreaterThanOrEqual(KIND_WEIGHTS.handoff * (2 / (RRF_K + 3)));
    expect(far!.score!).toBeLessThanOrEqual(KIND_WEIGHTS.handoff * SEMANTIC_FAR_WEIGHT * (2 / (RRF_K + 1)));
  });

  it('length bias (AWM-411): a short KNN-only hit gets SHORT_KNN_ONLY_WEIGHT; long KNN-only and short bm25 hits do not; it stacks with the far factor', async () => {
    const { project } = setup();
    // Title + body of exactly SHORT_KNN_ONLY_CHARS characters (trimmed): the first length that is not short.
    const pad = (title: string) => 'word '.repeat(60).slice(0, SHORT_KNN_ONLY_CHARS - title.length);
    const short = svc.tasks.create({ projectId: project.id, title: 'Zero downtime' }); // no query word
    const long = svc.tasks.create({ projectId: project.id, title: 'Colour swap', description: pad('Colour swap') });
    const lexical = svc.tasks.create({ projectId: project.id, title: 'Rollout' }); // short, but a bm25 candidate
    const farLong = svc.tasks.create({ projectId: project.id, title: 'Proxy drain', description: pad('Proxy drain') });
    const farShort = svc.tasks.create({ projectId: project.id, title: 'Certificates' });
    const length = (id: string) =>
      sqlite
        .prepare("SELECT length(trim(title)) + length(trim(body)) FROM search_docs WHERE kind = 'task' AND ref_id = ?")
        .pluck()
        .get(id) as number;
    expect(length(short.id)).toBeLessThan(SHORT_KNN_ONLY_CHARS);
    expect(length(long.id)).toBe(SHORT_KNN_ONLY_CHARS);
    expect(length(farLong.id)).toBe(SHORT_KNN_ONLY_CHARS);
    putVec('task', short.id, v(1, 0, 0, 0)); // KNN 1: the short doc is the nearest (bge-m3 length bias)
    putVec('task', long.id, v(0.9, 0.1, 0, 0)); // KNN 2
    putVec('task', lexical.id, v(0.8, 0.2, 0, 0)); // KNN 3, bm25 1
    putVec('task', farLong.id, v(0.1, 1, 0, 0)); // KNN 4, far
    putVec('task', farShort.id, v(0, 1, 0, 0)); // KNN 5, far
    stubQuery(v(1, 0, 0, 0));

    const res = await hybrid('rollout');
    const score = (id: string) => res.results.find((h) => h.id === id)!.score!;
    const w = KIND_WEIGHTS.task;
    expect(score(short.id)).toBeCloseTo((w / (RRF_K + 1)) * SHORT_KNN_ONLY_WEIGHT, 10);
    expect(score(long.id)).toBeCloseTo(w / (RRF_K + 2), 10);
    expect(score(lexical.id)).toBeCloseTo(w * (1 / (RRF_K + 1) + 1 / (RRF_K + 3)), 10);
    expect(score(farLong.id)).toBeCloseTo((w / (RRF_K + 4)) * SEMANTIC_FAR_WEIGHT, 10);
    expect(score(farShort.id)).toBeCloseTo((w / (RRF_K + 5)) * SEMANTIC_FAR_WEIGHT * SHORT_KNN_ONLY_WEIGHT, 10);
    // The long KNN-2 doc now outranks the short KNN-1 doc; the bm25 candidate stays first.
    expect(res.results.map((h) => h.id)).toEqual([lexical.id, long.id, short.id, farLong.id, farShort.id]);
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
    expect(exact.results[0]!.cosine).toBeUndefined();
    expect(all.results.map((h) => h.cosine)).toEqual([
      expect.closeTo(1),
      expect.closeTo(0.9 / Math.hypot(0.9, 0.1)),
      expect.closeTo(Math.SQRT1_2),
    ]);
    expect(exact.results.filter((h) => h.id === mine.id && h.kind === 'task')).toHaveLength(1);
    expect((await hybrid(key, { limit: 1 })).results).toHaveLength(1);
  });

  it('narrow filters run inside the KNN: 300 closer docs outside the filter do not hide the 3 inside it', async () => {
    const { project, actor } = setup();
    const { project: other } = svc.agents.register({ name: 'bob', project: 'other' });
    // Found only by the vectors: no doc shares a word with the query.
    const task = svc.tasks.create({ projectId: project.id, title: 'Alpha' });
    const adr = svc.decisions.create(project.id, { title: 'Beta', decision: 'Gamma' }, actor);
    const msg = svc.messages.post({ projectId: project.id, text: 'Delta' }, actor);
    putVec('task', task.id, v(1, 0.3, 0, 0));
    putVec('decision', adr.id, v(1, 0.35, 0, 0));
    putVec('message', msg.id, v(1, 0.4, 0, 0));
    sqlite.transaction(() => {
      for (let i = 0; i < 300; i++) {
        const noise = svc.tasks.create({ projectId: other.id, title: `Noise ${i}` });
        putVec('task', noise.id, v(1, i / 10_000, 0, 0)); // all nearer the query than the three above
      }
    })();
    stubQuery(v(1, 0, 0, 0));
    const ids = async (extra: Record<string, unknown>, visible?: Set<string>) => {
      const res = await hybrid('semantic', extra, visible);
      expect(res.mode).toBe('hybrid');
      return res.results.map((h) => `${h.kind}:${h.id}`).sort();
    };
    const mine = [`decision:${adr.id}`, `message:${msg.id}`, `task:${task.id}`];

    expect(await ids({ limit: 50 })).not.toContain(`task:${task.id}`); // unfiltered: the 50 nearest are all noise
    expect(await ids({ projectId: project.id })).toEqual(mine);
    expect(await ids({}, new Set([project.id]))).toEqual(mine);
    expect(await ids({ kinds: 'decision,message' })).toEqual([`decision:${adr.id}`, `message:${msg.id}`]);
    expect(await ids({ projectId: other.id, kinds: 'decision' })).toEqual([]); // nothing passes: no KNN at all

    // A filtered set above the prefilter threshold tries the table's nearest first, and runs inside the filter only
    // when too few of them pass.
    const wide = createSearchService(
      { db: { $client: sqlite } } as unknown as Parameters<typeof createSearchService>[0],
      {
        embedQuery: async () => v(1, 0, 0, 0),
        prefilterMax: 0,
      },
    );
    const prepare = vi.spyOn(sqlite, 'prepare');
    const within = () => prepare.mock.calls.filter(([sql]) => sql.includes('doc_id IN')).length;
    const wideIds = async (extra: Record<string, unknown>) =>
      (await wide.searchHybrid(SearchQuery.parse({ q: 'semantic', mode: 'hybrid', ...extra }))).results
        .map((h) => `${h.kind}:${h.id}`)
        .sort();
    expect(await wideIds({ projectId: project.id })).toEqual(mine); // none of the nearest 200 is in A: second KNN
    expect(within()).toBe(1);
    const noise = await wideIds({ projectId: other.id, limit: 50 }); // 200 of 200 pass: the first KNN is exact
    expect(noise).toHaveLength(50);
    expect(within()).toBe(1);
    expect(noise).toEqual(await ids({ projectId: other.id, limit: 50 })); // same as the KNN inside the filter
    expect(within()).toBe(2);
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
    const bare = createSearchService({ db: { $client: sqlite } } as unknown as Parameters<
      typeof createSearchService
    >[0]);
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

/**
 * Hybrid ranking probe set (AWM-275): a fixed corpus in a toy vector space shaped like bge-m3's (8 topic axes, a
 * baseline axis every vector shares and a query-only axis), so unrelated docs are not orthogonal: an unrelated doc
 * sits at cosine ~0.41 from a query, the on-topic target at ~0.82 and same-topic distractors in between. The toy space
 * overstates the separation: unrelated docs sit at ~0.5 x the target, while live bge-m3 candidates sit at 0.8-1.0 x
 * the best (AWM-397), so the probe MRR is an upper bound of what the semantic gate does on real data. Paraphrase
 * queries share no word with the doc that answers them. Each probe records the 1-based rank of its target in the
 * hybrid results (0 = absent). `PROBE_EXPECTED_RANKS` / `PROBE_EXPECTED_SUMMARY` hold the recorded behaviour: after
 * tuning the ranking, update those two constants (the diff is the improvement) and keep the sanity checks green.
 */
describe('hybrid ranking probe set', () => {
  const TOPICS = 9;
  /** Shared by every doc and query vector: the "same language, same board" similarity of any two texts. */
  const BASE = TOPICS;
  /** Only queries have it: what a short query says that no doc says the same way (keeps the target below 1). */
  const QUERY_ONLY = TOPICS + 1;
  const DIMS = TOPICS + 2;
  const AX = { deploy: 0, db: 1, auth: 2, ui: 3, search: 4, backup: 5, tests: 6, notify: 7, embed: 8 } as const;
  type Axis = keyof typeof AX;
  /**
   * A doc on one topic axis plus the shared baseline, with an offset on the next topic: a larger `off` is farther from
   * the topic's query. Cosine to a query on the same axis: ~0.82 at `off` 0, ~0.69 at 0.9; on another axis ~0.41.
   */
  const vec = (axis: Axis, off = 0): Float32Array => {
    const x = new Float32Array(DIMS);
    x[AX[axis]] = 1;
    x[(AX[axis] + 1) % TOPICS] = off;
    x[BASE] = 1;
    return x;
  };
  /** A query on one topic: the topic axis, the baseline and the query-only axis. */
  const queryVec = (axis: Axis): Float32Array => {
    const x = new Float32Array(DIMS);
    x[AX[axis]] = 1;
    x[BASE] = 1;
    x[QUERY_ONLY] = 1;
    return x;
  };
  const putVec = (kind: string, refId: string, v: Float32Array) =>
    sqlite
      .prepare('INSERT INTO search_vec (doc_id, embedding) VALUES (?, ?)')
      .run(`${kind}:${refId}`, Buffer.from(v.buffer));

  type Probe = { q: string; axis: Axis | null; target: string; kind: string; why: string };
  type Ref = { kind: string; id: string };
  let targets: Record<string, Ref>;
  let probes: Probe[];

  const seed = () => {
    const { project, actor } = setup();
    const { project: other } = svc.agents.register({ name: 'bob', project: 'beacon' });
    const t: Record<string, Ref> = {};
    const handoff = (title: string, changed: string, axis: Axis, off: number) => {
      const task = svc.tasks.create({ projectId: project.id, title });
      svc.tasks.update(task.id, { summary: { changed, files: [], remaining: '' } }, actor);
      putVec('task', task.id, vec(axis, off + 0.3));
      putVec('handoff', task.id, vec(axis, off));
    };

    // Targets: the semantically right doc for each paraphrase probe (closest to its query, no shared words).
    const noteHost = svc.tasks.create({ projectId: project.id, title: 'Infrastructure upkeep' });
    const note = (key: string, text: string, axis: Axis) => {
      const n = svc.noteEntries.add(noteHost.id, { text }, actor);
      putVec('note', n.id, vec(axis));
      t[key] = { kind: 'note', id: n.id };
    };
    note('rollout', 'Swap the colours, then drain the old container once health checks pass', 'deploy');
    note('restore', 'Nightly snapshot copies the sqlite volume; undo damage by replacing the file', 'backup');
    note('debounce', 'Debounce keystrokes in the filter box before querying', 'ui');
    const adr = (key: string, title: string, decision: string, axis: Axis) => {
      const d = svc.decisions.create(project.id, { title, decision }, actor);
      putVec('decision', d.id, vec(axis));
      t[key] = { kind: 'decision', id: d.id };
    };
    adr('access', 'Bearer tokens per agent', 'Sessions expire after a day; every request carries a token', 'auth');
    adr('engine', 'Use SQLite with WAL', 'Embedded, zero setup, one file to copy', 'db');
    const slow = svc.tasks.create({
      projectId: project.id,
      title: 'Vector scan takes 400ms on a cold cache',
      description: 'Profile the index walk',
    });
    putVec('task', slow.id, vec('search'));
    t.latency = { kind: 'task', id: slow.id };
    const toast = svc.documents.attach(
      noteHost.id,
      { name: 'toasts.md', content: 'Desktop pings fire on every answered question' },
      actor,
    );
    putVec('document', toast.id, vec('notify'));
    t.ping = { kind: 'document', id: toast.id };
    const ci = svc.tasks.create({
      projectId: project.id,
      title: 'CI gate',
      subtasks: ['run vitest related on changed files before the pull request'],
    });
    const ciStep = svc.tasks.get(ci.id).subtasks[0]!.id;
    putVec('subtask', ciStep, vec('tests'));
    t.gate = { kind: 'subtask', id: ciStep };
    const keyed = svc.tasks.create({ projectId: project.id, title: 'Tune the quantizer' });
    putVec('task', keyed.id, vec('search', 0.9));
    t.keyed = { kind: 'task', id: keyed.id };

    // Distractors: a handoff (kind weight 1) from another topic that shares ONE common word with a query.
    handoff('Header redesign', 'Reworked the site navigation and spacing', 'ui', 0.1);
    handoff('Column layout', 'Board layout polish, columns collapse on narrow screens', 'ui', 0.2);
    handoff('CSV import', 'Imported records from CSV into the importer', 'db', 0.3);
    handoff('Card animation', 'Slow animation on cards fixed', 'ui', 0.4);
    handoff('Message threads', 'Replies are grouped in the messages panel', 'ui', 0.5);
    handoff('Table columns', 'Merging two columns in the board table', 'ui', 0.6);
    handoff('Badge palette', 'Picked colours for the storage badge', 'ui', 0.7);
    handoff('Shared package', 'Typing fixes in the shared package', 'tests', 0.8);
    // Neutral filler across kinds and a second project.
    const msg = svc.messages.post(
      { projectId: project.id, text: 'Heads up: the proxy gets a new certificate on Friday' },
      actor,
    );
    putVec('message', msg.id, vec('deploy', 0.5));
    const fill = svc.tasks.create({
      projectId: other.id,
      title: 'Onboarding copy',
      description: 'Words for the first-run screen',
    });
    putVec('task', fill.id, vec('ui', 0.9));
    const otherNote = svc.noteEntries.add(fill.id, { text: 'Colour tokens live in one stylesheet' }, actor);
    putVec('note', otherNote.id, vec('ui', 0.8));
    const otherAdr = svc.decisions.create(
      other.id,
      { title: 'Monorepo', decision: 'One workspace for every package' },
      actor,
    );
    putVec('decision', otherAdr.id, vec('tests', 0.9));

    // Length bias (AWM-411): on live bge-m3 short texts sit closest to almost any query, so short titles that share
    // no query word (a subtask, an ADR) come before the long handoff that answers it. No word overlaps any probe.
    const recall = svc.tasks.create({
      projectId: project.id,
      title: 'Vector recall',
      subtasks: ['Try a few phrasings'],
    });
    svc.tasks.update(
      recall.id,
      {
        summary: {
          changed:
            'Embedded every task, note and handoff with bge-m3 on a background worker, saved each vector beside its row, and fused nearest neighbours with bm25 ranks using reciprocal rank fusion so paraphrased questions land on answers',
          files: [],
          remaining: '',
        },
      },
      actor,
    );
    putVec('subtask', svc.tasks.get(recall.id).subtasks[0]!.id, vec('embed')); // KNN 1
    const model = svc.decisions.create(
      project.id,
      { title: 'Use bge-m3', decision: 'Multilingual, runs on a GPU box' },
      actor,
    );
    putVec('decision', model.id, vec('embed', 0.1)); // KNN 2
    putVec('handoff', recall.id, vec('embed', 0.3)); // KNN 3, near (0.98 x the best cosine)
    t.recall = { kind: 'handoff', id: recall.id };
    return { t, key: svc.tasks.get(keyed.id).key! };
  };

  const buildProbes = (key: string): Probe[] => [
    // Paraphrases: the target shares no word with the query; a handoff from another topic shares one.
    {
      q: 'keep the site online while releasing',
      axis: 'deploy',
      target: 'rollout',
      kind: 'note',
      why: 'note vs handoff "site"',
    },
    {
      q: 'who may open the board after logging in',
      axis: 'auth',
      target: 'access',
      kind: 'decision',
      why: 'decision vs handoff "board"',
    },
    { q: 'recovering lost records', axis: 'backup', target: 'restore', kind: 'note', why: 'note vs handoff "records"' },
    {
      q: 'why are results slow to appear',
      axis: 'search',
      target: 'latency',
      kind: 'task',
      why: 'task vs handoff "slow"',
    },
    {
      q: 'alert me when someone replies',
      axis: 'notify',
      target: 'ping',
      kind: 'document',
      why: 'document vs handoff "replies"',
    },
    {
      q: 'automated checks before merging',
      axis: 'tests',
      target: 'gate',
      kind: 'subtask',
      why: 'subtask vs handoff "merging"',
    },
    {
      q: 'which storage engine did we pick',
      axis: 'db',
      target: 'engine',
      kind: 'decision',
      why: 'decision vs handoff "storage"',
    },
    { q: 'narrow the list by typing', axis: 'ui', target: 'debounce', kind: 'note', why: 'note vs handoff "typing"' },
    // Controls: the target also matches by words; it must stay first.
    { q: 'nightly snapshot', axis: 'backup', target: 'restore', kind: 'note', why: 'control: words and meaning agree' },
    { q: 'vitest related', axis: 'tests', target: 'gate', kind: 'subtask', why: 'control: words and meaning agree' },
    // Exact task key: the exact hit stays first whatever the vectors say.
    { q: key, axis: null, target: 'keyed', kind: 'task', why: 'exact key hit stays first' },
    // Length bias: short KNN-only titles nearer the query than the long handoff that answers it.
    {
      q: 'semantic lookup without keywords',
      axis: 'embed',
      target: 'recall',
      kind: 'handoff',
      why: 'long handoff vs short titles',
    },
  ];
  const PARAPHRASES = 8;
  /** Controls and the exact key, after the paraphrases: they must stay first. */
  const CONTROLS = 3;

  /**
   * RECORDED BEHAVIOUR. One line per probe, in `buildProbes` order: the 1-based rank of the target in the hybrid
   * results (0 = absent), after the semantic gate (SEMANTIC_NEAR_RATIO / SEMANTIC_FAR_WEIGHT) and the short KNN-only
   * factor (SHORT_KNN_ONLY_CHARS / SHORT_KNN_ONLY_WEIGHT); the plain RRF rank in brackets, and the rank before the
   * short KNN-only factor where it differs. Edit these after changing the ranking.
   *
   * The short KNN-only factor (AWM-411) costs two paraphrase probes here: this toy space has no length bias (every doc
   * is a short text and its cosine is pure topic), so the factor only hits the short targets that share no query word,
   * and they drop below one-word bm25 handoff distractors, which are exempt. On live bge-m3 short texts get a high
   * cosine from their shortness alone; there the same factor regressed none of the 10 AWM-397 paraphrase queries and
   * raised MAP@20 from .390 to .450. The last probe models that live case and gains from it.
   */
  const PROBE_EXPECTED_RANKS: readonly number[] = [
    1, // keep the site online while releasing (7): the target matches "the", so it is a bm25 candidate
    1, // who may open the board after logging in (1)
    2, // recovering lost records (10; 1 before the short KNN-only factor): below the "records" handoff
    6, // why are results slow to appear (11; 1 before the short KNN-only factor): below the "slow" / "replies" handoffs
    1, // alert me when someone replies (4)
    1, // automated checks before merging (2)
    1, // which storage engine did we pick (2)
    6, // narrow the list by typing (8): the distractor handoffs are on the same topic (ui), so they stay near
    1, // control: nightly snapshot (1)
    1, // control: vitest related (1)
    1, // exact key (1)
    1, // length bias: semantic lookup without keywords (2; 2 before the short KNN-only factor): the short ADR led
  ];
  /**
   * Recorded summary over the probes above: mean reciprocal rank (4 decimals) and the number of rank-1 targets.
   * Before the short KNN-only factor: 0.8889, 10 (0.9242, 10 over the first 11 probes). Plain RRF: 0.5174, 4.
   */
  const PROBE_EXPECTED_SUMMARY = { mrr: 0.8194, hitsAt1: 9 };

  beforeEach(() => {
    expect(ensureVecTable(sqlite, DIMS)).toBe(true);
    const seeded = seed();
    targets = seeded.t;
    probes = buildProbes(seeded.key);
    const queryVectors = new Map<string, Float32Array>();
    for (const p of probes) queryVectors.set(p.q, queryVec(p.axis ?? 'db')); // key query: a vector unrelated to its target
    vi.spyOn(svc.embeddings, 'embedQuery').mockImplementation(async (q: string) => queryVectors.get(q) ?? null);
  });

  const rankOf = async (p: Probe): Promise<number> => {
    const res = await svc.search.searchHybrid(SearchQuery.parse({ q: p.q, mode: 'hybrid', limit: 50 }));
    expect(res.mode).toBe('hybrid');
    const { kind, id } = targets[p.target]!;
    expect(kind).toBe(p.kind);
    if (process.env.PROBE_DEBUG) {
      const top = res.results
        .slice(0, 8)
        .map(
          (h) =>
            `${h.kind === kind && h.id === id ? '*' : ' '} ${h.score?.toFixed(5) ?? 'exact  '} ${h.kind} ${h.title} | ${h.snippet.slice(0, 60)}`,
        );
      console.log([p.q, ...top].join('\n  '));
    }
    return res.results.findIndex((h) => h.kind === kind && h.id === id) + 1;
  };

  it('paraphrase probes share no query word with their target, and a handoff distractor matches by one word', () => {
    for (const p of probes.slice(0, PARAPHRASES)) {
      const { kind, id } = targets[p.target]!;
      const stop = new Set([
        'the',
        'a',
        'are',
        'to',
        'me',
        'by',
        'in',
        'of',
        'did',
        'we',
        'who',
        'may',
        'when',
        'why',
        'after',
        'before',
        'which',
        'while',
      ]);
      const byWord = p.q
        .split(' ')
        .filter((w) => !stop.has(w))
        .map((w) => svc.search.search(SearchQuery.parse({ q: w, limit: 50 })).results);
      expect(
        byWord.some((res) => res.some((h) => h.kind === kind && h.id === id)),
        `${p.q}: target must not match by words`,
      ).toBe(false);
      expect(
        byWord.some((res) => res.some((h) => h.kind === 'handoff')),
        `${p.q}: needs a handoff distractor`,
      ).toBe(true);
    }
  });

  it('records the target rank of every probe and the MRR / hits@1 summary', async () => {
    const ranks: number[] = [];
    for (const p of probes) ranks.push(await rankOf(p));
    const mrr = ranks.reduce((s, r) => s + (r > 0 ? 1 / r : 0), 0) / ranks.length;
    const hitsAt1 = ranks.filter((r) => r === 1).length;
    if (process.env.PROBE_DEBUG) console.log(JSON.stringify({ ranks, mrr, hitsAt1 }));
    expect(ranks).toEqual([...PROBE_EXPECTED_RANKS]);
    expect({ mrr: Number(mrr.toFixed(4)), hitsAt1 }).toEqual(PROBE_EXPECTED_SUMMARY);
    expect(ranks.slice(PARAPHRASES, PARAPHRASES + CONTROLS)).toEqual([1, 1, 1]); // controls and the exact key never regress
  });
});
