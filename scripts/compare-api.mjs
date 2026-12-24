#!/usr/bin/env node
// Compares the answers of two AWM servers, one on the SQLite file and one on the PostgreSQL copy of it (`awm
// migrate-db`). It sends only reads. Prints per request: equal or different, items and time on each side, and the JSON
// paths that differ, never a value. Search and `recall` rank differently on the two databases, so for them it prints
// how many results both have and does not count a difference.
//
//   AWM_TOKEN=<token> node scripts/compare-api.mjs <url A> <url B>
//
// Run both servers on copies: a running server writes to its database, and with real use the answers drift apart.
// Exit code: 0 = all equal, 1 = a difference or an answer other than 200, 2 = wrong arguments or no answer.
import { pathToFileURL } from 'node:url';

const TASKS_PER_PROJECT = 3;
const QUERIES = 10;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The paths where `a` and `b` differ (`tasks[].labels`); the key order of objects does not matter. */
export function diffPaths(a, b, path = '$', out = new Set()) {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.add(`${path}.length`);
    const ids = (list) => list.map((x) => (isObject(x) ? x.id : undefined));
    const [ia, ib] = [ids(a), ids(b)];
    if ([...ia, ...ib].some((id) => id === undefined)) {
      for (let i = 0; i < Math.min(a.length, b.length); i++) diffPaths(a[i], b[i], `${path}[]`, out);
      return out;
    }
    // Items with an id are compared by id, so one missing or moved item does not make all the others differ.
    const byId = new Map(b.map((x) => [x.id, x]));
    if (ia.some((id) => !byId.has(id)) || ib.some((id) => !ia.includes(id))) out.add(`${path}[].id`);
    else if (ia.some((id, i) => id !== ib[i])) out.add(`${path} (order)`);
    for (const x of a) if (byId.has(x.id)) diffPaths(x, byId.get(x.id), `${path}[]`, out);
  } else if (isObject(a) && isObject(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (Object.hasOwn(a, key) && Object.hasOwn(b, key)) diffPaths(a[key], b[key], `${path}.${key}`, out);
      else out.add(`${path}.${key}`);
    }
  } else if (a !== b) out.add(path);
  return out;
}

/** How many hits both lists have. */
export function overlap(a, b) {
  // Hits of `recall` have no id.
  const keys = (hits) => new Set(hits.map((h) => JSON.stringify([h.kind, h.id ?? [h.taskId, h.date, h.title]])));
  const inB = keys(b);
  return [...keys(a)].filter((k) => inB.has(k)).length;
}

async function request(base, token, path, body) {
  const started = performance.now();
  const res = await fetch(new URL(path, base), {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(body && { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }),
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  const ms = Math.round(performance.now() - started);
  return { status: res.status, ms, json: res.ok ? JSON.parse(text) : null };
}

export async function compare(baseA, baseB, token, print = console.log) {
  let different = 0;
  /** Asks both servers, one after the other; `hits` = compare as a search. Returns the answer of A. */
  async function check(label, path, { body, hits } = {}) {
    const a = await request(baseA, token, path, body);
    const b = await request(baseB, token, path, body);
    const time = `${a.ms} / ${b.ms} ms`;
    if (a.status !== 200 || b.status !== 200) {
      different++;
      print(`FAILED     ${label}: HTTP ${a.status} / ${b.status}, ${time}`);
      return null;
    }
    if (hits) {
      const [x, y] = [hits(a.json), hits(b.json)];
      if (!x || !y) {
        different++;
        print(`FAILED     ${label}: no result list, ${time}`);
      } else print(`overlap    ${label}: ${overlap(x, y)} in both, ${x.length} / ${y.length} hits, ${time}`);
      return a.json;
    }
    const paths = [...diffPaths(a.json, b.json)];
    if (paths.length) different++;
    const size = (v) => (Array.isArray(v) ? `${v.length}` : '1');
    print(`${paths.length ? 'DIFFERENT ' : 'equal     '} ${label}: ${size(a.json)} / ${size(b.json)} items, ${time}`);
    for (const p of paths) print(`             ${p}`);
    return a.json;
  }

  const queries = new Set();
  const projects = (await check('projects', '/api/projects')) ?? [];
  for (const [i, { id }] of projects.entries()) {
    const at = `project ${i + 1}`;
    const base = `/api/projects/${encodeURIComponent(id)}`;
    const tasks = (await check(`${at} tasks`, `${base}/tasks?includeArchived=true`)) ?? [];
    await check(`${at} activity`, `${base}/activity?limit=500`);
    // Evenly spread over the board; the longest word of a title is a query that finds something.
    const step = Math.max(1, Math.ceil(tasks.length / TASKS_PER_PROJECT));
    for (let n = 0; n < tasks.length; n += step) {
      await check(`${at} task ${n + 1}`, `/api/tasks/${encodeURIComponent(tasks[n].id)}`);
      const words = tasks[n].title.match(/[\p{L}\p{N}]+/gu) ?? [];
      if (words.length) queries.add(words.reduce((x, y) => (y.length > x.length ? y : x)).slice(0, 200));
    }
  }
  for (const [i, query] of [...queries].slice(0, QUERIES).entries()) {
    await check(`search ${i + 1}`, `/api/search?limit=50&q=${encodeURIComponent(query)}`, { hits: (r) => r.results });
    const params = { name: 'recall', arguments: { query, limit: 20 } };
    await check(`recall ${i + 1}`, '/mcp', {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params },
      hits: (r) => r.result?.structuredContent?.hits ?? JSON.parse(r.result?.content?.[0]?.text ?? '{}').hits,
    });
  }
  print(different ? `${different} request(s) differ or failed` : 'All answers are equal');
  return different;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [a, b, ...rest] = process.argv.slice(2);
  if (!URL.canParse(a) || !URL.canParse(b) || rest.length) {
    console.error('usage: AWM_TOKEN=<token> node scripts/compare-api.mjs <url A> <url B>');
    process.exit(2);
  }
  try {
    process.exitCode = (await compare(a, b, process.env.AWM_TOKEN)) ? 1 : 0;
  } catch (e) {
    // Not the parse error of a body: it quotes the text.
    console.error(e instanceof SyntaxError ? 'An answer is not JSON' : `${e.message} ${e.cause?.code ?? ''}`);
    process.exitCode = 2;
  }
}
