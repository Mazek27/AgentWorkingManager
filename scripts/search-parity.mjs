#!/usr/bin/env node
// Search parity: the Rust SearchService against the Node search service started with AWM_EMBED=off, on two copies of
// the same database (never the live one; both copies are opened for writing, WAL files appear next to them).
//
//   pnpm build   # packages/shared + packages/server dist
//   node scripts/search-parity.mjs <db copy for Node> <db copy for Rust> [--queries N]
//
// Queries are derived from the data (task titles, keys, ids, ...); nothing of it is printed or written outside the
// work directory (target/search-parity): the report names the query number, its kind and the differing fields only.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.AWM_EMBED = 'off';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const [nodeDb, rustDb] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!nodeDb || !rustDb) {
  console.error('usage: node scripts/search-parity.mjs <db for Node> <db for Rust>');
  process.exit(2);
}
const work = join(root, 'target', 'search-parity');
mkdirSync(work, { recursive: true });

const { openDb } = await import(join(root, 'packages/server/dist/db/index.js'));
const { createServices } = await import(join(root, 'packages/server/dist/services/index.js'));
const { EventBus } = await import(join(root, 'packages/server/dist/events.js'));
const { SearchQuery } = await import(join(root, 'packages/server/node_modules/@awm/shared/dist/index.js'));

const { sqlite, db } = openDb(nodeDb);
const svc = createServices(db, new EventBus());

// ---- queries from the data (deterministic: ordered by id, every n-th row)
const pick = (rows, n) => rows.filter((_, i) => i % n === 0);
const tasks = sqlite
  .prepare(
    "SELECT t.id, t.title, t.description, t.project_id AS projectId, p.key || '-' || t.number AS key FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.deleted_at IS NULL ORDER BY t.id",
  )
  .all();
const words = (s) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
const longest = (s) => words(s).sort((a, b) => b.length - a.length)[0];
const titled = tasks.filter((t) => words(t.title).length >= 3);
const queries = [];
const add = (kind, q, extra = {}) => q && queries.push({ type: 'search', kind, q: q.slice(0, 200), ...extra });
for (const t of pick(titled, Math.max(1, Math.floor(titled.length / 8)))) add('one word', longest(t.title));
for (const t of pick(titled, Math.max(1, Math.floor(titled.length / 8))))
  add('two words', words(t.title).slice(0, 2).join(' '));
for (const t of pick(titled, Math.max(1, Math.floor(titled.length / 8))))
  add('three words', words(t.title).slice(0, 3).join(' '));
for (const t of pick(tasks, Math.max(1, Math.floor(tasks.length / 4))).slice(0, 4)) add('key', t.key);
for (const t of pick(tasks, Math.max(1, Math.floor(tasks.length / 4))).slice(0, 2))
  add('key lower', t.key.toLowerCase());
for (const t of pick(tasks, Math.max(1, Math.floor(tasks.length / 4))).slice(0, 3)) add('id', t.id);
for (const t of pick(tasks, Math.max(1, Math.floor(tasks.length / 4))).slice(0, 2)) add('#id', `#${t.id}`);
for (const t of pick(titled, Math.max(1, Math.floor(titled.length / 6))).slice(0, 5))
  add('any word', `${t.title} zzqx unrelated words`, { anyWord: true });
for (const t of pick(titled, Math.max(1, Math.floor(titled.length / 6))).slice(0, 4))
  add('punctuation', `"${longest(t.title)}" -x (y): ${words(t.title)[0]}*`);
for (const t of pick(titled, Math.max(1, Math.floor(titled.length / 6))).slice(0, 2))
  add('limit and kinds', longest(t.title), { limit: 5, kinds: ['task', 'handoff', 'note'] });
for (const t of pick(titled, Math.max(1, Math.floor(titled.length / 6))).slice(0, 2))
  add('project filter', longest(t.title), { projectId: t.projectId });
const nonAscii = tasks
  .filter((t) => /\P{ASCII}/u.test(t.title))
  .flatMap((t) => words(t.title).filter((w) => /\P{ASCII}/u.test(w)));
for (const w of pick(nonAscii, Math.max(1, Math.floor(nonAscii.length / 5))).slice(0, 5)) add('non-ascii', w);
for (const w of pick(nonAscii, Math.max(1, Math.floor(nonAscii.length / 5))).slice(0, 3))
  add('non-ascii stripped', w.normalize('NFD').replace(/\p{M}/gu, ''));
add('only punctuation', ' - * " ');
add('empty match', 'zzqxnothing');
for (const t of pick(titled, Math.max(1, Math.floor(titled.length / 10))).slice(0, 10))
  queries.push({
    type: 'related',
    kind: 'related',
    projectId: t.projectId,
    title: t.title,
    description: t.description,
    exclude: [t.id],
  });

// ---- Node
const run = (q) => {
  if (q.type === 'related') {
    const text = `${q.title} ${q.description ?? ''}`.replace(/\s+/g, ' ').trim().slice(0, 200).trim();
    if (!text) return [];
    const sq = SearchQuery.parse({
      q: text,
      mode: 'hybrid',
      kinds: ['handoff', 'decision', 'task', 'project_notes'],
      projectId: q.projectId,
      limit: 10,
    });
    return svc.search
      .searchHybrid(sq, '*', { anyWordFallback: true })
      .then((r) => r.results.filter((h) => !(h.taskId && q.exclude.includes(h.taskId))).slice(0, 5));
  }
  const sq = SearchQuery.parse({
    q: q.q,
    ...(q.limit ? { limit: q.limit } : {}),
    ...(q.kinds ? { kinds: q.kinds } : {}),
    ...(q.projectId ? { projectId: q.projectId } : {}),
  });
  return svc.search.search(sq, '*', { anyWord: q.anyWord === true }).results;
};
const nodeOut = [];
for (const q of queries) nodeOut.push(JSON.parse(JSON.stringify(await run(q))));
sqlite.close();

// ---- Rust (an ignored test of awm-core reads the queries and writes its hits)
writeFileSync(join(work, 'queries.json'), JSON.stringify(queries));
const rustOutPath = 'target/search-parity/rust.json'; // relative to the repo root: the Rust runner may be a container
const r = spawnSync(
  'node',
  [
    join(root, 'scripts/cargo.mjs'),
    'test',
    '-p',
    'awm-core',
    'search::tests::parity_with_node',
    '--',
    '--ignored',
    '--nocapture',
  ],
  {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      AWM_SEARCH_PARITY_DB: relative(root, resolve(rustDb)),
      AWM_SEARCH_PARITY_QUERIES: 'target/search-parity/queries.json',
      AWM_SEARCH_PARITY_OUT: rustOutPath,
    },
  },
);
if (r.status !== 0) process.exit(r.status ?? 1);
const rustOut = JSON.parse(readFileSync(join(root, rustOutPath), 'utf8'));

// ---- compare
const canon = (v) =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, canon(v[k])]),
        )
      : v;
let bad = 0;
const byKind = {};
queries.forEach((q, i) => {
  const a = canon(nodeOut[i]);
  const b = canon(rustOut[i]);
  byKind[q.kind] = byKind[q.kind] ?? { n: 0, hits: 0, diff: 0 };
  byKind[q.kind].n++;
  byKind[q.kind].hits += a.length;
  if (JSON.stringify(a) === JSON.stringify(b)) return;
  bad++;
  byKind[q.kind].diff++;
  const fields = new Set();
  if (a.length !== b.length) fields.add(`count ${a.length} vs ${b.length}`);
  a.forEach((h, j) => {
    if (!b[j]) return;
    if (h.id !== b[j].id || h.kind !== b[j].kind) fields.add(`order@${j}`);
    for (const k of new Set([...Object.keys(h), ...Object.keys(b[j])]))
      if (JSON.stringify(h[k]) !== JSON.stringify(b[j][k])) fields.add(k);
  });
  console.log(`DIFF query #${i} (${q.kind}): ${[...fields].join(', ')}`);
});
console.log(`${queries.length} queries, ${queries.length - bad} identical, ${bad} different`);
console.table(byKind);
process.exit(bad ? 1 : 0);
