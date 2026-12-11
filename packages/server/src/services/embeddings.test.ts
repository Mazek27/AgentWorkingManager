import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { searchVecDims } from '../db/vec.js';
import { EventBus } from '../events.js';
import { restoreEmbeddingTables } from '../testing/embeddings-schema.js';
import {
  contentHash,
  EMBED_MAX_CHARS,
  EMBED_SKIP_MODEL,
  embedText,
  isNoiseDoc,
  NOISE_MESSAGE_PATTERNS,
} from './embeddings.js';
import { type EmbedConfig, type EmbeddingsClient, EmbedError } from './embeddings-client.js';
import { createServices, type Services } from './index.js';

class FakeClient implements EmbeddingsClient {
  readonly model = 'fake-embed';
  readonly url = 'http://fake:11434';
  dims = 4;
  fail = false;
  calls: string[][] = [];
  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls.push(texts);
    if (this.fail) throw new EmbedError('connect ECONNREFUSED', true);
    return texts.map((t) => {
      const v = new Float32Array(this.dims);
      for (let i = 0; i < t.length; i++) v[i % this.dims]! += t.charCodeAt(i);
      v[0]! += 1;
      return v;
    });
  }
  async probe() {
    if (this.fail) return { ok: false, error: 'connect ECONNREFUSED' };
    return { ok: true, dims: this.dims };
  }
  embedded(): string[] {
    return this.calls.flat();
  }
}

const cfg = (enabled: EmbedConfig['enabled'] = 'auto'): EmbedConfig => ({
  enabled,
  url: 'http://fake:11434',
  model: 'fake-embed',
  timeoutMs: 1000,
  batchSize: 16,
});

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];
let client: FakeClient;
let clock: number;

function boot(mode: EmbedConfig['enabled'] = 'auto') {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  restoreEmbeddingTables(sqlite);
  client = new FakeClient();
  clock = Date.parse('2026-10-13T10:00:00Z');
  svc = createServices(opened.db, new EventBus(), {
    embeddings: { config: cfg(mode), client, now: () => clock, statusCacheMs: 0, queryCooldownMs: 30_000 },
  });
}

beforeEach(() => boot());
afterEach(() => sqlite.close());

const count = (sql: string, ...args: unknown[]) =>
  sqlite
    .prepare(sql)
    .pluck()
    .get(...args) as number;
const vecCount = () => count('SELECT count(*) FROM search_vec');
const stateOf = (docId: string) =>
  sqlite.prepare('SELECT model, content_hash AS hash FROM search_embeddings WHERE doc_id = ?').get(docId) as
    | { model: string; hash: string }
    | undefined;

async function drain(limit = 3): Promise<number> {
  let total = 0;
  for (let i = 0; i < 100; i++) {
    const n = await svc.embeddings.runOnce(limit);
    if (n === 0) return total;
    total += n;
  }
  throw new Error('runOnce never settled');
}

function seed() {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  const a = svc.tasks.create({
    projectId: project.id,
    title: 'Add hybrid search',
    description: 'Combine BM25 and cosine with RRF.',
  });
  const b = svc.tasks.create({
    projectId: project.id,
    title: 'Embeddings worker',
    description: 'Bus driven dirty queue over search_docs.',
  });
  const msg = svc.messages.post(
    { projectId: project.id, text: 'The vec0 table is created at runtime, not by a migration.' },
    { agentId: agent.id },
  );
  return { agent, project, a, b, msg };
}

describe('noise filter', () => {
  it.each([
    'Deploying AWM-260 (export/import of custom fields): merging, then running scripts/deploy.mjs',
    'deploying AWM-249 (task keys in parentId inputs)',
    'Deployed `main` f04e4af (PR #99): board on awm-green',
    'Redeploying the board from main',
    'Merged PR #89 (effort hardening: per-file subtask timers)',
    'Merging + deploying PR #132 (awm worker PR 1/3)',
    'Merged and deployed AWM-251 due-soon notifications (PR #136, main 1af35d0)',
    'Released v1.4.0 of the plugin',
    'Holding /tmp/awm-merge-deploy.lock: merging AWM-253 (PR #131)',
    'PR #115 is queued on /tmp/awm-merge-deploy.lock: once it holds the lock it merges',
    'Taking the merge/deploy lock for PR #140',
    'Ledger on main: migrations through 0048_sprints, protocol 31, plugin 0.49.0.',
    'Migration ledger on main: 0042_task_parent, 0043_task_keys',
    'Collision watch: 0043 is being taken by PR #113',
    'AWM-256 (notifications follow-ups) merged and deployed. PR #134 is 784305c',
    'Done #iIOh40f5oiCl: PR #129 merged (b48d3ed) and deployed (awm-green, health ok)',
  ])('skips the message %j', (text) => {
    expect(isNoiseDoc('message', text)).toBe(true);
  });

  it.each([
    'FYI: the main checkout is on branch feat/llm-gpu-service, do not switch it',
    'Heads-up: task #5_kXczymvgXm reserves protocol v29 for the subtask model field',
    'Planned AWM-253 (GPU Ollama llm service in docker-compose.yml)',
    'The deployment docs need a section about the merge lock',
  ])('keeps the message %j', (text) => {
    expect(isNoiseDoc('message', text)).toBe(false);
  });

  it('skips plugin test-result notes; other kinds are never noise', () => {
    expect(isNoiseDoc('note', 'tests: 14 passed, 0 failed (0.29 s) — vitest')).toBe(true);
    expect(isNoiseDoc('note', 'Decided to keep the vec table out of the migrations')).toBe(false);
    expect(isNoiseDoc('task', 'Deploying the GPU service')).toBe(false);
    expect(isNoiseDoc('decision', 'Merged PR conventions')).toBe(false);
    expect(NOISE_MESSAGE_PATTERNS.length).toBeGreaterThan(0);
  });

  it('embedText joins title and body and truncates; contentHash covers model, title and body', () => {
    expect(embedText('  T ', '\nbody\n')).toBe('T\nbody');
    expect(embedText('', 'only body')).toBe('only body');
    expect(embedText('t', 'x'.repeat(20_000))).toHaveLength(EMBED_MAX_CHARS);
    expect(contentHash('m', 'a', 'b')).toMatch(/^[0-9a-f]{64}$/);
    expect(contentHash('m', 'a', 'b')).not.toBe(contentHash('m2', 'a', 'b'));
    expect(contentHash('m', 'a\nb', '')).not.toBe(contentHash('m', 'a', 'b'));
  });
});

describe('embeddings service', () => {
  it('reports status without touching the model; runOnce does nothing before a probe sized the table', async () => {
    seed();
    const s = svc.embeddings.status();
    expect(s).toMatchObject({
      enabled: true,
      mode: 'auto',
      model: 'fake-embed',
      dims: 1024,
      ready: false,
      embedded: 0,
      lastError: null,
    });
    expect(s.pending).toBeGreaterThanOrEqual(3);
    expect(client.calls).toHaveLength(0);
  });

  it('backfills every doc: vectors for real text, skip rows for noise and short docs', async () => {
    const { project, a, msg } = seed();
    const noise = svc.messages.post({ projectId: project.id, text: 'Deploying main 01292f0 now (PR #117)' });
    const short = svc.messages.post({ projectId: project.id, text: 'ok thanks' });
    expect(await svc.embeddings.probe()).toBe(true);
    expect(searchVecDims(sqlite)).toBe(4);
    const settled = await drain();
    const docs = count('SELECT count(*) FROM search_docs');
    expect(settled).toBe(docs);
    expect(count('SELECT count(*) FROM search_embeddings')).toBe(docs);
    expect(stateOf(`task:${a.id}`)?.model).toBe('fake-embed');
    expect(stateOf(`message:${msg.id}`)?.model).toBe('fake-embed');
    expect(stateOf(`message:${noise.id}`)?.model).toBe(EMBED_SKIP_MODEL);
    expect(stateOf(`message:${short.id}`)?.model).toBe(EMBED_SKIP_MODEL);
    expect(client.embedded().some((t) => t.startsWith('Deploying'))).toBe(false);
    expect(vecCount()).toBe(count('SELECT count(*) FROM search_embeddings WHERE model <> ?', EMBED_SKIP_MODEL));
    expect(svc.embeddings.status()).toMatchObject({ ready: true, pending: 0, dims: 4, lastError: null });
    expect(svc.embeddings.status().embedded).toBe(vecCount());
    // Nothing left: no further model calls.
    const calls = client.calls.length;
    expect(await svc.embeddings.runOnce()).toBe(0);
    expect(client.calls).toHaveLength(calls);
  });

  it('re-embeds an edited task: from the bus scope at once, and from the sweep without an event', async () => {
    const { project, a, b } = seed();
    await svc.embeddings.probe();
    await drain();
    const before = stateOf(`task:${a.id}`)!.hash;
    svc.tasks.update(a.id, { description: 'Reciprocal rank fusion of FTS5 and sqlite-vec.' });
    svc.embeddings.markDirty({ type: 'task.changed', projectId: project.id, taskId: a.id });
    client.calls = [];
    expect(await drain()).toBe(1);
    expect(client.embedded()).toEqual(['Add hybrid search\nReciprocal rank fusion of FTS5 and sqlite-vec.']);
    expect(stateOf(`task:${a.id}`)!.hash).not.toBe(before);
    expect(stateOf(`task:${a.id}`)!.hash).toBe(
      contentHash('fake-embed', 'Add hybrid search', 'Reciprocal rank fusion of FTS5 and sqlite-vec.'),
    );
    expect(count('SELECT count(*) FROM search_vec WHERE doc_id = ?', `task:${a.id}`)).toBe(1);

    // Changed by another process: no event here, the sweep finds the hash mismatch.
    sqlite.prepare('UPDATE tasks SET description = ? WHERE id = ?').run('Changed elsewhere, by the CLI.', b.id);
    client.calls = [];
    expect(await svc.embeddings.runOnce()).toBe(0);
    expect(await svc.embeddings.sweep()).toEqual({ dirty: 1, pruned: 0 });
    expect(svc.embeddings.status().pending).toBe(1);
    expect(await drain()).toBe(1);
    expect(client.embedded()).toEqual(['Embeddings worker\nChanged elsewhere, by the CLI.']);
  });

  it('a doc that turns into noise loses its vector', async () => {
    const { project, a } = seed();
    await svc.embeddings.probe();
    await drain();
    sqlite.prepare('UPDATE tasks SET title = ?, description = ? WHERE id = ?').run('x', '', a.id);
    svc.embeddings.markDirty({ type: 'task.changed', projectId: project.id, taskId: a.id });
    expect(await drain()).toBe(1);
    expect(stateOf(`task:${a.id}`)?.model).toBe(EMBED_SKIP_MODEL);
    expect(count('SELECT count(*) FROM search_vec WHERE doc_id = ?', `task:${a.id}`)).toBe(0);
  });

  it('prunes the vector of a deleted doc in the sweep', async () => {
    const { msg } = seed();
    await svc.embeddings.probe();
    await drain();
    const id = `message:${msg.id}`;
    expect(count('SELECT count(*) FROM search_vec WHERE doc_id = ?', id)).toBe(1);
    sqlite.prepare('DELETE FROM messages WHERE id = ?').run(msg.id);
    expect(stateOf(id)).toBeUndefined(); // trigger on search_docs
    expect(count('SELECT count(*) FROM search_vec WHERE doc_id = ?', id)).toBe(1);
    expect(await svc.embeddings.sweep()).toEqual({ dirty: 0, pruned: 1 });
    expect(count('SELECT count(*) FROM search_vec WHERE doc_id = ?', id)).toBe(0);
  });

  it('a model failure keeps the state and the queue; it recovers once the model answers', async () => {
    seed();
    client.fail = true;
    expect(await svc.embeddings.probe()).toBe(false);
    expect(svc.embeddings.status()).toMatchObject({ ready: false, lastError: 'connect ECONNREFUSED', dims: 1024 });
    client.fail = false;
    expect(await svc.embeddings.probe()).toBe(true);
    const pending = svc.embeddings.status().pending;
    client.fail = true;
    await expect(svc.embeddings.runOnce()).rejects.toThrow(/ECONNREFUSED/);
    expect(svc.embeddings.status()).toMatchObject({ ready: false, pending, embedded: 0 });
    expect(vecCount()).toBe(0);
    client.fail = false;
    await drain();
    expect(svc.embeddings.status()).toMatchObject({ ready: true, pending: 0, lastError: null });
  });

  it('a model with another dimension rebuilds the vector table and re-embeds everything', async () => {
    seed();
    await svc.embeddings.probe();
    await drain();
    const embedded = vecCount();
    expect(embedded).toBeGreaterThan(0);
    client.dims = 8;
    expect(await svc.embeddings.probe()).toBe(true);
    expect(searchVecDims(sqlite)).toBe(8);
    expect(count('SELECT count(*) FROM search_embeddings')).toBe(0);
    expect(vecCount()).toBe(0);
    await drain();
    expect(vecCount()).toBe(embedded);
    expect(svc.embeddings.status().dims).toBe(8);
  });

  it('a dimension change seen by runOnce (no probe) rebuilds the table too', async () => {
    seed();
    await svc.embeddings.probe();
    await drain();
    const embedded = vecCount();
    client.dims = 6;
    svc.tasks.create({
      projectId: svc.projects.list()[0]!.id,
      title: 'One more task',
      description: 'Triggers a run with the new model.',
    });
    await drain();
    expect(searchVecDims(sqlite)).toBe(6);
    expect(vecCount()).toBe(embedded + 1);
  });

  it('runOnce writes nothing when aborted while the model answers', async () => {
    seed();
    await svc.embeddings.probe();
    const ctrl = new AbortController();
    const orig = client.embed.bind(client);
    client.embed = async (t) => {
      ctrl.abort();
      return orig(t);
    };
    expect(await svc.embeddings.runOnce(10, { signal: ctrl.signal })).toBe(0);
    expect(vecCount()).toBe(0);
  });

  it('embedQuery returns a vector of the table dimension, null otherwise, and cools down after a failure', async () => {
    seed();
    // Table is 1024 wide (openDb), the fake model gives 4: unusable for KNN.
    expect(await svc.embeddings.embedQuery('hybrid search')).toBeNull();
    await svc.embeddings.probe();
    const v = await svc.embeddings.embedQuery('hybrid search');
    expect(v).toBeInstanceOf(Float32Array);
    expect(v).toHaveLength(4);
    expect(await svc.embeddings.embedQuery('   ')).toBeNull();
    client.fail = true;
    expect(await svc.embeddings.embedQuery('hybrid search')).toBeNull();
    client.fail = false;
    const calls = client.calls.length;
    expect(await svc.embeddings.embedQuery('hybrid search')).toBeNull(); // cooldown: model not called
    expect(client.calls).toHaveLength(calls);
    clock += 30_001;
    expect(await svc.embeddings.embedQuery('hybrid search')).toHaveLength(4);
  });

  it('embedQuery coalesces calls of one tick into one request, each caller gets its own vector', async () => {
    seed();
    await svc.embeddings.probe();
    client.calls = [];
    const texts = ['alpha query', 'beta query', 'gamma query'];
    const out = await Promise.all(texts.map((t) => svc.embeddings.embedQuery(t)));
    expect(client.calls).toEqual([texts]);
    const expected = (await client.embed(texts)) as Float32Array[];
    out.forEach((v, i) => expect(Array.from(v!)).toEqual(Array.from(expected[i]!)));
    // Sequential awaited calls still make one request each.
    client.calls = [];
    await svc.embeddings.embedQuery('one');
    await svc.embeddings.embedQuery('two');
    expect(client.calls).toEqual([['one'], ['two']]);
  });

  it('embedQuery: a failing batch gives null to every caller and starts the cooldown once', async () => {
    seed();
    await svc.embeddings.probe();
    client.calls = [];
    client.fail = true;
    const out = await Promise.all(['a one', 'b two', 'c three'].map((t) => svc.embeddings.embedQuery(t)));
    expect(out).toEqual([null, null, null]);
    expect(client.calls).toHaveLength(1);
    client.fail = false;
    expect(await svc.embeddings.embedQuery('after')).toBeNull(); // cooldown
    expect(client.calls).toHaveLength(1);
    clock += 30_001;
    expect(await svc.embeddings.embedQuery('after')).toHaveLength(4);
  });

  it('embedQuery in another process picks up a search_vec the leader rebuilt with another dimension', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'awm-embed-'));
    const file = join(dir, 'awm.db');
    const leaderDb = openDb(file);
    restoreEmbeddingTables(leaderDb.sqlite);
    const followerDb = openDb(file); // caches the 1024-wide table of openDb
    try {
      const leaderClient = new FakeClient();
      const followerClient = new FakeClient();
      const leader = createServices(leaderDb.db, new EventBus(), {
        embeddings: { config: cfg(), client: leaderClient, statusCacheMs: 0 },
      });
      const follower = createServices(followerDb.db, new EventBus(), {
        embeddings: { config: cfg(), client: followerClient, statusCacheMs: 0 },
      });
      expect(follower.embeddings.status().dims).toBe(1024);
      expect(await leader.embeddings.probe()).toBe(true); // rebuilds search_vec 4 wide
      const v = await follower.embeddings.embedQuery('hybrid search');
      expect(v).toHaveLength(4);
      expect(follower.embeddings.status()).toMatchObject({ dims: 4, lastError: null });
    } finally {
      leaderDb.sqlite.close();
      followerDb.sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a field.changed event re-checks the field values of the project', async () => {
    const { project, a } = seed();
    // A text field value's doc (as the custom_field_values triggers write it).
    sqlite
      .prepare(
        "INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body) VALUES ('field', ?, ?, ?, '', ?)",
      )
      .run(`f1:${a.id}`, project.id, a.id, 'Vector search and ranking');
    await svc.embeddings.probe();
    await drain();
    expect(stateOf(`field:f1:${a.id}`)?.model).toBe('fake-embed');
    // Rewritten behind the services' back (as a definition change would), then the project-level event.
    sqlite.prepare("UPDATE search_docs SET body = ? WHERE kind = 'field'").run('Vector search, ranking and fusion');
    svc.embeddings.markDirty({ type: 'field.changed', projectId: project.id });
    client.calls = [];
    expect(await drain()).toBe(1);
    expect(client.embedded()).toEqual(['Vector search, ranking and fusion']);
  });

  it('mode off: disabled, no model calls, nothing embedded', async () => {
    sqlite.close();
    boot('off');
    seed();
    expect(svc.embeddings.status()).toMatchObject({ enabled: false, mode: 'off', dims: null, ready: false });
    expect(await svc.embeddings.probe()).toBe(false);
    expect(await svc.embeddings.runOnce()).toBe(0);
    expect(await svc.embeddings.embedQuery('x y z')).toBeNull();
    expect(client.calls).toHaveLength(0);
  });
});
