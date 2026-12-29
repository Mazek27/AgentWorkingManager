// outbox.rs against outbox.mjs: the same calls on the same files must give the same answer, requests and files, and both
// must be able to work on one AWM_HOME at the same time.
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PROBE, viaRust } from './helpers/client-probe.mjs';

const LIB = pathToFileURL(join(import.meta.dirname, '../hooks/scripts/lib.mjs')).href;
// The functions of crates/awm-client/examples/probe/outbox.rs in Node.
const NODE = `
  import { existsSync } from 'node:fs';
  const lib = await import(${JSON.stringify(LIB)});
  const outbox = await import(${JSON.stringify(LIB.replace('lib.mjs', 'outbox.mjs'))});
  const replay = ({ clock, ...opts } = {}) => {
    let i = 0;
    return lib.replayOutbox(clock ? { ...opts, clock: () => clock[Math.min(i++, clock.length - 1)] } : opts);
  };
  const adapted = {
    replayOutbox: async (opts) => [outbox.outboxReplayedThisRun(), await replay(opts), outbox.outboxReplayedThisRun()],
    withOutboxLock: (waitMs) =>
      lib.withOutboxLock((held) => [held, existsSync(process.env.AWM_HOME + '/outbox.lock')], { waitMs }),
    enqueueMany: (who, n) => {
      let taken = 0;
      for (let i = 0; i < n; i++) {
        const body = { text: who + '-' + i };
        if (lib.enqueue({ method: 'POST', path: '/api/tasks/t1/notes', body })) taken++;
      }
      return taken;
    },
    replayMany: async (n, opts) => {
      const out = [];
      for (let i = 0; i < n; i++) out.push(await replay(opts));
      return out;
    },
  };
  const [name, args] = JSON.parse(process.argv[1]);
  let out;
  try {
    out = { value: await (adapted[name] ?? outbox[name])(...args) };
  } catch (e) {
    out = { error: e.message };
  }
  process.stdout.write(JSON.stringify(out));
`;
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AWM_')));

function viaNode(name, args, { env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', NODE, JSON.stringify([name, args])], {
      env: { ...clean, ...env },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`${name}: exit ${code}`))));
  });
}

const DOWN_URL = 'http://127.0.0.1:1';
const OTHER_URL = 'http://127.0.0.1:4555';
const NOTES = '/api/tasks/t1/notes';
const HOUR = 60 * 60 * 1000;
const HEADERS = [
  'accept',
  'authorization',
  'content-type',
  'x-awm-agent-id',
  'x-awm-agent-secret',
  'x-awm-original-timestamp',
];

let server;
let url;
let answer; // (request) => [status, json, delayMs]
let requests;
const homes = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const headers = Object.fromEntries(HEADERS.filter((h) => h in req.headers).map((h) => [h, req.headers[h]]));
      const seen = { method: req.method, url: req.url, headers, body: Buffer.concat(chunks).toString() };
      requests.push(seen);
      const [status, json, delayMs = 0] = answer(seen);
      const timer = setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(json === undefined ? '' : JSON.stringify(json));
      }, delayMs);
      res.on('close', () => clearTimeout(timer));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => {
  answer = () => [200, {}];
  requests = [];
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

const newHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'awm-client-outbox-'));
  homes.push(home);
  return home;
};
/** Environment of a child; HOME too, so nothing can reach the real ~/.awm. */
const envOf = (home, over = {}) => ({ HOME: home, AWM_HOME: home, AWM_URL: url, ...over });

let seq = 0;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
/** An outbox entry. Its id is no hex, so the mask below leaves it alone. */
const entry = (over = {}) => ({
  v: 1,
  id: `entry-${++seq}`,
  ts: ago(60_000),
  method: 'POST',
  path: NOTES,
  body: { text: `note ${seq}` },
  agentId: 'a1',
  sessionId: 's1',
  ...over,
});
const lines = (...entries) => entries.map((e) => `${typeof e === 'string' ? e : JSON.stringify(e)}\n`).join('');

/** Files to create; `{text, age}` sets the mtime back. */
function fill(home, files) {
  for (const [name, file] of Object.entries(files)) {
    const path = join(home, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, file.text ?? file);
    if (file.age) utimesSync(path, new Date(Date.now() - file.age), new Date(Date.now() - file.age));
  }
}

/** Exact text of every file (modes differ on purpose: Node leaves them to the umask), with generated ids, times and the path of the home masked. */
function snapshot(home) {
  const mask = (text) =>
    text
      .replaceAll(home, '<home>')
      .replace(/"id":"[0-9a-f]{16}","ts":"[^"]+Z"/g, '"id":"<id>","ts":"<ts>"')
      .replace(/"failedAt":"\d{4}-[^"]+Z"/g, '"failedAt":"<now>"')
      .replace(/^\d{4}-[^"\s]+Z$/, '<now>'); // outbox.failed.seen
  const out = {};
  for (const e of readdirSync(home, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    const name = path
      .slice(home.length + 1)
      .replace(/(pending\.)\d{13}-\d+-[0-9a-f]{8}\.jsonl$/, '$1<unique>')
      .replace(/\.\d+\.tmp$/, '.<pid>.tmp');
    expect(out, `two files named ${name}`).not.toHaveProperty([name]);
    out[name] = mask(readFileSync(path, 'utf8'));
  }
  return out;
}

/**
 * Runs `calls` ([name, ...args], one process each) in Node and in Rust, each on its own home with `files`, and expects
 * the same answers, requests and files. Returns those of the Rust side.
 */
async function same(calls, { files = {}, env, between } = {}) {
  const sides = [];
  for (const via of [viaNode, viaRust]) {
    const home = newHome();
    fill(home, files);
    requests = [];
    const answers = [];
    for (const [name, ...args] of calls) {
      answers.push(await via(name, args, { env: envOf(home, env) }));
      between?.(home);
    }
    sides.push({
      answers: JSON.parse(JSON.stringify(answers).replaceAll(home, '<home>')),
      requests,
      files: snapshot(home),
    });
  }
  expect(sides[1]).toEqual(sides[0]);
  const { answers, files: left } = sides[1];
  return {
    values: answers.map((a) => a.value),
    errors: answers.map((a) => a.error),
    sent: sides[1].requests,
    files: left,
    text: (name) => left[name],
  };
}
const replayed = (outcome) => [false, outcome, true];
const parsed = (text) =>
  (text ?? '')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const texts = (list) => list.map((e) => (typeof e.body === 'string' ? JSON.parse(e.body) : e.body).text);
const queue = (...entries) => ({ 'outbox.jsonl': lines(...entries) });
const note = (text) => ({ method: 'POST', path: NOTES, body: { text } });

describe.skipIf(!PROBE)('replay_outbox', () => {
  it('without files: empty, and the paths', async () => {
    const r = await same([['replayOutbox'], ['outboxHasEntries'], ['outboxPath'], ['outboxFailedPath']]);
    expect(r.values).toEqual([replayed('empty'), false, '<home>/outbox.jsonl', '<home>/outbox.failed.jsonl']);
    expect(r.files).toEqual({});
  });

  it('drains in order with the headers, the original time and the body as queued', async () => {
    const r = await same([['replayOutbox']], {
      files: {
        ...queue(
          entry(),
          entry({ agentId: null }),
          entry({ agentId: 'a1.secret' }),
          entry({
            agentId: 7,
            method: 'PATCH',
            path: '/api/subtasks/s1',
            body: { b: 1.5, 10: 'ä😀', a: [1e21, null] },
          }),
          entry({ method: 'PUT', path: '/api/tasks/t1/subtasks/sync', body: 'text' }),
          entry({ method: 'POST', path: '/api/tasks/t1/links', body: undefined }),
          entry({ body: null }),
        ),
        token: 'tok\n',
        'sessions/s1.json': JSON.stringify({ agentId: 'a1', agentSecret: 'sec' }),
      },
    });
    expect(r.values).toEqual([replayed('drained')]);
    expect(r.sent).toHaveLength(7);
    expect(r.sent[0].headers).toMatchObject({ 'x-awm-agent-secret': 'sec', authorization: 'Bearer tok' });
    expect(r.text('outbox.jsonl')).toBe('');
  });

  it('dead letters: refused, malformed and expired entries, with the keys another version wrote', async () => {
    answer = (req) => (req.body.includes('bad') ? [400, { error: 'text: too short' }] : [200, {}]);
    const r = await same([['replayOutbox'], ['failedWritesLine'], ['failedWritesLine']], {
      files: {
        ...queue(
          entry({ body: { text: 'bad' }, future: { z: 1, a: [2.5] }, reason: 'own', 5: 'five' }),
          '{not json',
          '[1]',
          'null',
          '"text"',
          entry({ path: '/api/tasks/t1' }),
          entry({ path: '/api/tasks/t1/notes?x' }),
          entry({ path: '/api/tasks//notes' }),
          entry({ path: 5 }),
          entry({ method: 'PUT' }),
          entry({ ts: 'yesterday' }),
          entry({ ts: 5 }),
          entry({ ts: ago(25 * HOUR), extra: true }),
          entry(),
        ),
        'outbox.failed.jsonl': '{"n":1}\r\n\n  \nbroken\nnull\n{"failedAt":5}\n{"failedAt":"2020-01-01T00:00:00.000Z"}',
      },
    });
    expect(r.values[0]).toEqual(replayed('drained'));
    expect(r.values[1]).toMatch(/^AWM: 14 board write/);
    expect(r.values[2]).toBe('');
    expect(r.sent).toHaveLength(2);
    const failed = r.text('outbox.failed.jsonl').split('\n');
    expect(failed).toHaveLength(19);
    expect(failed[5]).toMatch(/^\{"5":"five","v":1,.*"future":\{"z":1,"a":\[2.5\]\},"reason":"rejected","failedAt":/);
  }, 60_000);

  it('a transient answer stops it and keeps the rest', async () => {
    for (const status of [500, 503, 401, 403, 408, 429]) {
      answer = (req) => (req.body.includes('stop') ? [status, { error: 'x' }] : [200, {}]);
      const kept = [entry({ body: { text: 'stop' } }), entry()];
      const r = await same([['replayOutbox']], { files: queue(entry(), ...kept) });
      expect(r.values, String(status)).toEqual([replayed('offline')]);
      expect(r.sent).toHaveLength(2);
      expect(r.text('outbox.jsonl')).toBe(lines(...kept));
      expect(Object.keys(r.files)).toEqual(['outbox.jsonl']);
    }
  }, 60_000);

  it('other refusals are dead letters', async () => {
    for (const status of [404, 409, 422]) {
      answer = () => [status, undefined];
      const r = await same([['replayOutbox']], { files: queue(entry()) });
      expect(r.values, String(status)).toEqual([replayed('drained')]);
      expect(parsed(r.text('outbox.failed.jsonl'))[0]).toMatchObject({ status, reason: 'rejected' });
    }
  }, 60_000);

  it('board down: the file is not rewritten', async () => {
    const text = `${lines(entry(), entry())}\r\n\n`; // blank lines would not survive a rewrite
    const r = await same([['replayOutbox']], { files: { 'outbox.jsonl': text }, env: { AWM_URL: DOWN_URL } });
    expect(r.values).toEqual([replayed('offline')]);
    expect(r.text('outbox.jsonl')).toBe(text);
  });

  it('stops at maxEntries and when the budget is spent', async () => {
    const files = queue(entry(), entry(), entry());
    let r = await same([['replayOutbox', { maxEntries: 2 }]], { files });
    expect([r.values[0], r.sent.length]).toEqual([replayed('partial'), 2]);
    r = await same([['replayOutbox', { budgetMs: 0 }]], { files });
    expect([r.values[0], r.sent.length]).toEqual([replayed('partial'), 0]);
    // Readings: the start, then one before each request.
    r = await same([['replayOutbox', { clock: [10, 10, 1000, 2510] }]], { files });
    expect([r.values[0], r.sent.length]).toEqual([replayed('partial'), 2]);
    expect(parsed(r.text('outbox.jsonl'))).toHaveLength(1);
  });

  it('a request gets no more time than the budget has left', async () => {
    answer = () => [200, {}, 20_000];
    const started = Date.now();
    const files = queue(entry(), entry());
    const r = await same([['replayOutbox', { budgetMs: 300, clock: [0] }]], { files });
    expect([r.values[0], r.sent.length]).toEqual([replayed('offline'), 1]);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.text('outbox.jsonl')).toBe(files['outbox.jsonl']);
  });

  it("another board's entries stay in place, block nothing and only expire", async () => {
    const [a, b] = [entry({ url: OTHER_URL }), entry({ url: OTHER_URL })];
    const old = entry({ url: OTHER_URL, ts: ago(25 * HOUR) });
    const mine = [entry({ url }), entry(), entry({ url: '' }), entry({ url: 5 })];
    let r = await same([['replayOutbox', { maxEntries: 4 }]], {
      files: queue(a, mine[0], old, mine[1], b, mine[2], mine[3]),
    });
    expect(r.values).toEqual([replayed('drained')]);
    expect(texts(r.sent)).toEqual(texts(mine));
    expect(r.text('outbox.jsonl')).toBe(lines(a, b));

    // Only fresh ones: no lock needed, a new write goes out at once.
    r = await same([['replayOutbox'], ['sendOrQueue', NOTES, note('new')]], {
      files: { ...queue(a, b), 'outbox.lock': '' },
    });
    expect(r.values).toEqual([replayed('empty'), { status: 'sent', result: {} }]);
    expect(r.files).toHaveProperty(['outbox.lock']);
  });

  it('the rewrite removes what it handled by id or raw line, counted, and keeps what came meanwhile', async () => {
    const [a, b, x] = [entry(), entry(), entry({ body: { text: 'other process' } })];
    const noId = entry({ id: undefined });
    for (const via of [viaNode, viaRust]) {
      const home = newHome();
      fill(home, queue(a, noId, 'broken', b));
      requests = [];
      answer = () => {
        if (requests.length === 1) fill(home, queue(x, 'broken', a, noId, noId, 'broken', b, a));
        return [200, {}];
      };
      expect(await via('replayOutbox', [], { env: envOf(home) })).toEqual({ value: replayed('drained') });
      expect(requests).toHaveLength(3);
      expect(readFileSync(join(home, 'outbox.jsonl'), 'utf8')).toBe(lines(x, noId, 'broken', a));
      expect(existsSync(join(home, 'outbox.lock'))).toBe(false);
    }
  });

  it('a lock held by another: nothing is sent', async () => {
    const files = { ...queue(entry()), 'outbox.lock': '' };
    const r = await same([['replayOutbox'], ['sendOrQueue', NOTES, { ...note('new'), agentId: 'a1' }]], { files });
    expect(r.values).toEqual([replayed('partial'), { status: 'queued', reason: 'behind' }]);
    expect(r.sent).toEqual([]);
    expect(Object.keys(r.files).sort()).toEqual(['outbox.jsonl', 'outbox.lock', 'outbox.pending.<unique>']);
    expect(r.text('outbox.jsonl')).toBe(files['outbox.jsonl']);
  });

  it('the failed file keeps its newest 1000 lines', async () => {
    const files = {
      ...queue(entry({ ts: ago(25 * HOUR) })),
      'outbox.failed.jsonl': lines(...Array.from({ length: 1000 }, (_, n) => ({ n }))),
    };
    const failed = parsed((await same([['replayOutbox']], { files })).text('outbox.failed.jsonl'));
    expect(failed).toHaveLength(1000);
    expect(failed[0]).toEqual({ n: 1 });
  });

  it('a file error ends it as offline, dead letters written first', async () => {
    const files = { ...queue('broken', entry()), 'outbox.failed.jsonl/x': '' };
    const r = await same([['replayOutbox']], { files });
    expect(r.values).toEqual([replayed('offline')]);
    expect(r.text('outbox.jsonl')).toBe(files['outbox.jsonl']);
    expect(r.files).not.toHaveProperty(['outbox.lock']);
  });

  // Not a comparison: Node sends and dead-letters the half as an escape, this client as U+FFFD.
  it('half an emoji: the queued line stays as it is and is found again for removal', async () => {
    const line = JSON.stringify(entry({ body: { text: 'cut \ud83d' } }));
    const home = newHome();
    fill(home, queue(line, line.replace(/"id":"[^"]+",/, '')));
    const before = readFileSync(join(home, 'outbox.jsonl'), 'utf8');
    expect(before).toContain('\\ud83d');
    const file = join(home, 'outbox.jsonl');
    answer = () => [503, {}];
    await viaRust('replayOutbox', [], { env: envOf(home) });
    expect(readFileSync(file, 'utf8')).toBe(before);
    answer = () => [200, {}];
    await viaRust('replayOutbox', [{ maxEntries: 1 }], { env: envOf(home) });
    expect(readFileSync(file, 'utf8')).toBe(before.slice(before.indexOf('\n') + 1));
    await viaRust('replayOutbox', [], { env: envOf(home) });
    expect(readFileSync(file, 'utf8')).toBe('');
    expect(texts(requests)).toEqual(['cut \ufffd', 'cut \ufffd', 'cut \ufffd']);
  });
});

describe.skipIf(!PROBE)('send_or_queue', () => {
  it('sends when nothing is queued; a refusal is an error and queues nothing', async () => {
    answer = (req) => (req.url.includes('nope') ? [404, { error: 'no task' }] : [200, { ok: true }]);
    const r = await same([
      ['sendOrQueue', '/api/tasks/t1/links', { method: 'POST', body: { commits: ['abc'] }, agentId: 'a1' }],
      ['sendOrQueue', '/api/tasks/nope/links', { method: 'POST', body: {} }],
    ]);
    expect(r.values[0]).toEqual({ status: 'sent', result: { ok: true } });
    expect(r.errors[1]).toContain('HTTP 404: no task');
    expect(r.files).toEqual({});
  });

  it('queues on a transient answer and when the board is down', async () => {
    const write = { method: 'PATCH', body: { status: 'done' }, agentId: 'a1', sessionId: 's9' };
    for (const status of [500, 401, 429]) {
      answer = () => [status, { error: 'boom' }];
      const r = await same([['sendOrQueue', '/api/subtasks/s1', write]]);
      expect(r.values).toEqual([{ status: 'queued', reason: 'offline' }]);
      expect(parsed(r.text('outbox.jsonl'))).toEqual([
        { v: 1, id: '<id>', ts: '<ts>', url, path: '/api/subtasks/s1', ...write },
      ]);
    }
    const calls = [1, 2].map((n) => ['sendOrQueue', NOTES, note(`n${n}`)]);
    const r = await same(calls, { env: { AWM_URL: `${DOWN_URL}/mcp/` } });
    expect(texts(parsed(r.text('outbox.jsonl')))).toEqual(['n1', 'n2']);
  }, 60_000);

  it('queued writes go first; an unfinished replay leaves the new one behind them', async () => {
    const files = queue(entry());
    let r = await same([['sendOrQueue', NOTES, note('new')]], { files });
    expect(r.values[0].status).toBe('sent');
    expect(r.sent).toHaveLength(2);
    expect(r.sent[1].headers).not.toHaveProperty('x-awm-original-timestamp');
    answer = () => [503, {}];
    r = await same([['sendOrQueue', NOTES, note('new')]], { files });
    expect(r.values).toEqual([{ status: 'queued', reason: 'offline' }]);
    expect(r.sent).toHaveLength(1);
    expect(parsed(r.text('outbox.jsonl'))).toHaveLength(2);
  });

  it('a write that cannot be queued gives the error of the board, or its own behind a queue', async () => {
    answer = () => [503, { error: 'busy' }];
    const call = ['sendOrQueue', NOTES, note('x'.repeat(70 * 1024))];
    expect((await same([call])).errors[0]).toContain('HTTP 503: busy');
    expect((await same([call], { files: queue(entry()) })).errors[0]).toBe(`outbox: could not queue POST ${NOTES}`);
  });

  it('any other write is only sent', async () => {
    answer = () => [503, { error: 'busy' }];
    const files = queue(entry());
    const calls = [
      ['/api/tasks/t1/subtasks', 'POST'],
      ['/api/agents/a1/heartbeat', 'POST'],
      [NOTES, 'PUT'],
      [`${NOTES}/x`, 'POST'],
    ].map(([path, method]) => ['sendOrQueue', path, { method, body: {} }]);
    const r = await same(calls, { files });
    expect(r.sent).toHaveLength(4);
    expect(r.files['outbox.jsonl']).toContain(files['outbox.jsonl']);
  });
});

describe.skipIf(!PROBE)('enqueue', () => {
  it('writes the same line: given and missing fields, key order', async () => {
    const r = await same([
      ['enqueue', note('ä😀 \u2028 "q" \\ \u0001')],
      ['enqueue', { ...note('x'), id: 'own', ts: '2026-01-01T00:00:00.000Z', url: OTHER_URL, other: 1 }],
      ['enqueue', { method: 'POST', path: NOTES, id: '', ts: '', url: '', agentId: '', sessionId: 's' }],
      ['enqueue', { method: 'POST', path: NOTES, body: null, agentId: null }],
      ['enqueue', {}],
      ['outboxHasEntries'],
    ]);
    expect(r.values).toEqual(Array(6).fill(true));
    const all = r.text('outbox.jsonl').split('\n');
    expect(all[2]).toBe(
      `{"v":1,"id":"<id>","ts":"<ts>","url":"${url}","method":"POST","path":"${NOTES}","agentId":"","sessionId":"s"}`,
    );
  });

  it('64 KiB in bytes is the limit', async () => {
    const base = { id: 'own', ts: '2026-01-01T00:00:00.000Z', method: 'POST', path: NOTES };
    const rest = JSON.stringify({ v: 1, ...base, url, body: { text: '' }, agentId: null, sessionId: null }).length;
    const fits = 'ä'.repeat(Math.floor((65536 - rest) / 2)) + 'x'.repeat((65536 - rest) % 2);
    const r = await same([
      ['enqueue', { ...base, body: { text: fits } }],
      ['enqueue', { ...base, body: { text: `${fits}x` } }],
    ]);
    expect(r.values).toEqual([true, false]);
  });

  it('past 500 lines the oldest are dead letters; pending files are absorbed first', async () => {
    const entries = Array.from({ length: 499 }, () => entry());
    const pending = (n, ...list) => ({ [`outbox.pending.000000000000${n}-1-aaaaaaaa.jsonl`]: lines(...list) });
    const [p1, p2] = [entry(), entry()];
    const r = await same([['enqueue', note('newest')]], {
      files: {
        ...queue('broken', ...entries),
        ...pending(2, p2, 'raw', 'raw'),
        ...pending(1, p1, entries[3]), // a crash between append and delete left entries[3] in both
        'outbox.pending.0000000000003-1-bb.tmp': 'half a line',
      },
    });
    const left = r.text('outbox.jsonl').trimEnd().split('\n');
    expect(left).toHaveLength(500);
    expect(left.slice(-4, -1)).toEqual([JSON.stringify(p1), JSON.stringify(p2), 'raw']);
    expect(parsed(r.text('outbox.failed.jsonl')).map((e) => e.raw ?? e.id)).toEqual([
      'broken',
      ...entries.slice(0, 3).map((e) => e.id),
    ]);
    expect(Object.keys(r.files).sort()).toEqual([
      'outbox.failed.jsonl',
      'outbox.jsonl',
      'outbox.pending.0000000000003-1-bb.tmp',
    ]);
  });

  it('without the lock the write waits in its own file, then is absorbed', async () => {
    const files = { ...queue(entry()), 'outbox.lock': '' };
    let count = 0;
    const r = await same([['enqueue', note('unlocked')], ['outboxHasEntries'], ['enqueue', note('locked')]], {
      files,
      between: (home) => {
        if (count++ % 3 === 0) {
          expect(readFileSync(join(home, 'outbox.jsonl'), 'utf8')).toBe(files['outbox.jsonl']);
          rmSync(join(home, 'outbox.lock'));
        }
      },
    });
    expect(texts(parsed(r.text('outbox.jsonl'))).slice(1)).toEqual(['unlocked', 'locked']);
    expect(Object.keys(r.files)).toEqual(['outbox.jsonl']);
  });

  it('a file error: not queued, the lock released', async () => {
    const r = await same([['enqueue', note('x')]], { files: { 'outbox.jsonl/x': '' } });
    expect(r.values).toEqual([false]);
    expect(r.files).not.toHaveProperty(['outbox.lock']);
  });
});

describe.skipIf(!PROBE)('with_outbox_lock', () => {
  it('takes, releases, takes over a stale one and leaves a fresh one', async () => {
    expect((await same([['withOutboxLock', 250]])).values).toEqual([[true, true]]);
    const stale = await same([['withOutboxLock', 0]], { files: { 'outbox.lock': { text: '', age: 60_000 } } });
    expect([stale.values, stale.files]).toEqual([[[true, true]], {}]);
    const fresh = await same([['withOutboxLock', 60]], { files: { 'outbox.lock': { text: '', age: 20_000 } } });
    expect(fresh.values).toEqual([[false, true]]);
    expect(fresh.files).toHaveProperty(['outbox.lock']);
  });
});

describe.skipIf(!PROBE || process.platform === 'win32')('file modes of the client', () => {
  const modeOf = (path) => (statSync(path).mode & 0o777).toString(8);
  const modes = (home) =>
    Object.fromEntries(readdirSync(home).map((n) => [n.replace(/\d.*/, '#'), modeOf(join(home, n))]));

  it('every outbox file is 0600 and a new AWM home 0700', async () => {
    const home = join(newHome(), 'new');
    const env = envOf(home);
    await viaRust('enqueue', [entry()], { env });
    expect([modeOf(home), modes(home)]).toEqual(['700', { 'outbox.jsonl': '600' }]);
    answer = () => [400, {}];
    await viaRust('replayOutbox', [], { env }); // rewrites the outbox, writes a dead letter
    await viaRust('failedWritesLine', [], { env });
    writeFileSync(join(home, 'outbox.lock'), '');
    await viaRust('enqueue', [entry()], { env });
    rmSync(join(home, 'outbox.lock'));
    const all = ['outbox.failed.jsonl', 'outbox.failed.seen', 'outbox.jsonl', 'outbox.pending.#'];
    expect(modes(home)).toEqual(Object.fromEntries(all.map((n) => [n, '600'])));
  });

  it('tightens an outbox of the Node scripts, leaves the home and other files alone; Node goes on with it', async () => {
    const home = newHome();
    const env = envOf(home);
    await viaNode('enqueue', [entry()], { env });
    writeFileSync(join(home, 'other'), '');
    for (const n of ['outbox.jsonl', 'other']) chmodSync(join(home, n), 0o664);
    chmodSync(home, 0o755);
    await viaRust('enqueue', [entry()], { env });
    expect([modeOf(home), modes(home)]).toEqual(['755', { 'outbox.jsonl': '600', other: '664' }]);
    await viaNode('enqueue', [entry()], { env });
    expect(parsed(readFileSync(join(home, 'outbox.jsonl'), 'utf8'))).toHaveLength(3);
    answer = () => [200, {}];
    requests = [];
    expect((await viaNode('replayOutbox', [], { env })).value).toBeTruthy();
    expect(requests).toHaveLength(3);
  });
});

describe.skipIf(!PROBE)('Node and Rust on one outbox', () => {
  it('parallel writers with replays running: every write arrives or stays queued exactly once', async () => {
    const home = newHome();
    const env = envOf(home);
    const sides = [viaNode, viaRust];
    // Slow enough that a replay holds the lock longer than a writer waits for it.
    let pendingSeen = false;
    answer = () => {
      pendingSeen ||= readdirSync(home).some((n) => /^outbox\.pending\..*\.jsonl$/.test(n));
      return [200, {}, 15];
    };
    // Generous limits: a request cut off after the board took it would be sent again, by design of the outbox.
    const limits = { budgetMs: 60_000, maxEntries: 40 };
    const writers = Array.from({ length: 12 }, (_, i) => sides[i % 2]('enqueueMany', [`w${i}`, 20], { env }));
    const replays = Array.from({ length: 6 }, (_, i) => sides[i % 2]('replayMany', [8, limits], { env }));
    for (const w of await Promise.all(writers)) expect(w).toEqual({ value: 20 });
    await Promise.all(replays);

    const wanted = Array.from({ length: 12 }, (_, i) => Array.from({ length: 20 }, (_, n) => `w${i}-${n}`)).flat();
    const queued = readdirSync(home)
      .filter((n) => /^outbox\.(jsonl|pending\..*\.jsonl)$/.test(n))
      .flatMap((n) => parsed(readFileSync(join(home, n), 'utf8')));
    expect([...texts(requests), ...texts(queued)].sort()).toEqual(wanted.sort());
    expect(requests.length).toBeGreaterThan(0);
    expect(pendingSeen).toBe(true);

    for (let i = 0; i < 20 && (await viaRust('outboxHasEntries', [], { env })).value; i++) {
      await sides[i % 2]('replayOutbox', [limits], { env });
    }
    expect(texts(requests).sort()).toEqual(wanted);
    expect(readdirSync(home)).toEqual(['outbox.jsonl']); // no lock, tmp, pending or failed file left
  }, 120_000);
});
