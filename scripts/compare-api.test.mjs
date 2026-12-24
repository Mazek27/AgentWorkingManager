import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { compare, diffPaths, overlap } from './compare-api.mjs';

const paths = (a, b) => [...diffPaths(a, b)];

test('diffPaths names paths and ignores the key order', () => {
  assert.deepEqual(paths({ a: 1, b: { c: null } }, { b: { c: null }, a: 1 }), []);
  assert.deepEqual(paths({ a: 1, b: [{ x: 1 }, { x: 2 }] }, { a: '1', b: [{ x: 1 }, { x: 3 }] }), ['$.a', '$.b[].x']);
  assert.deepEqual(paths({ a: null }, {}), ['$.a']);
  assert.deepEqual(paths([1, 2], [1]), ['$.length']);
  assert.deepEqual(paths({ a: [] }, { a: {} }), ['$.a']);
});

test('diffPaths matches items by id', () => {
  const [x, y] = [
    { id: 'x', n: 1 },
    { id: 'y', n: 2 },
  ];
  assert.deepEqual(paths([x, y], [y, x]), ['$ (order)']);
  assert.deepEqual(paths([x, y], [y]), ['$.length', '$[].id']);
  assert.deepEqual(paths([x, y], [x, { id: 'y', n: 3 }]), ['$[].n']);
});

test('overlap counts the common hits', () => {
  const hit = (kind, id) => ({ kind, id });
  assert.equal(overlap([hit('task', '1'), hit('note', '1')], [hit('note', '1'), hit('task', '2')]), 1);
  const recalled = (taskId) => ({ kind: 'task', taskId, date: null, title: 'T' });
  assert.equal(overlap([recalled('1'), recalled('2')], [recalled('2'), recalled('1')]), 2);
});

test('compare counts differences, fails on a refused request and prints no value', async (t) => {
  const start = async (title) => {
    const server = createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer good') return res.writeHead(401).end();
      const path = new URL(req.url, 'http://x').pathname;
      const answer = {
        '/api/projects': [{ id: 'p' }],
        '/api/projects/p/tasks': [{ id: 't', title }],
        '/api/projects/p/activity': [],
        '/api/tasks/t': { id: 't', title: 'secret' },
        '/api/search': { results: [{ kind: 'task', id: 't' }] },
        '/mcp': { result: { structuredContent: { hits: [] } } },
      };
      res.end(JSON.stringify(answer[path]));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}`;
  };
  const [a, b] = [await start('secret one'), await start('secret two')];
  const lines = [];
  assert.equal(await compare(a, a, 'good', () => {}), 0);
  assert.equal(await compare(a, b, 'good', (l) => lines.push(l)), 1);
  const text = lines.join('\n');
  assert.match(text, /DIFFERENT {2}project 1 tasks: 1 \/ 1 items.*\n +\$\[\]\.title/);
  assert.match(text, /search 1: 1 in both, 1 \/ 1 hits/);
  assert.doesNotMatch(text, /secret/);
  assert.equal(await compare(a, a, 'bad', () => {}), 1);
});
