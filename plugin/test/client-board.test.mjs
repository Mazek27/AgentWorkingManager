// The `node` side of every comparison was recorded from the Node originals into test/golden (helpers/golden.mjs) and is
// not re-recorded to make the client pass.
// agents.rs, steps.rs and the reservations of paths.rs against lib.mjs and path-reservations.mjs: the same answers, the
// same requests in the same order, and the same files, both at every request and at the end.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PROBE } from './helpers/client-probe.mjs';
import { both, tree } from './helpers/client-state.mjs';
import { golden } from './helpers/golden.mjs';

const NOW = Date.parse('2026-03-01T12:00:00.000Z');
const iso = (offset = 0) => new Date(NOW + offset).toISOString();
const HEADERS = ['accept', 'authorization', 'content-type', 'x-awm-agent-id', 'x-awm-agent-secret'];
const STARTED = Date.now();
/**
 * The time of this test run, wherever a function used the clock, the name of the home as a project name, and the random
 * ids and the modes (0600 in Rust, the umask in Node) of the outbox files.
 */
const maskNow = (v) =>
  JSON.parse(
    JSON.stringify(v)
      .replace(/awm-client-state-\w{6}/g, '<name>')
      .replace(/(\\"id\\":\\")[0-9a-f]{16}/g, '$1<id>')
      .replace(/("awm\/outbox[^"]*":")\d{3} /g, '$1')
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (at) => (Date.parse(at) >= STARTED ? '<now>' : at)),
  );

describe.skipIf(!PROBE)('library functions that call the board', () => {
  let server;
  let url;
  // One entry per side: Node, then Rust.
  let sides = [];
  // `'<METHOD> <url>'` -> `[status, body, delay ms]`, or a function of the number of earlier requests.
  let routes = {};

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', () => {
        const { home, seen } = sides.at(-1);
        const headers = Object.fromEntries(HEADERS.filter((h) => h in req.headers).map((h) => [h, req.headers[h]]));
        const text = Buffer.concat(chunks).toString().replaceAll(home, '<home>');
        const entry = { call: `${req.method} ${req.url}`, headers, body: text, files: tree(home, 0) };
        seen.push(entry);
        res.on('close', () => {
          entry.answered = res.writableFinished;
        });
        const route = routes[entry.call] ?? [404, { error: 'Route not found' }];
        const [status, body, delay = 0] = typeof route === 'function' ? route(seen.length - 1) : route;
        setTimeout(() => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body));
        }, delay);
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => {
    server?.closeAllConnections();
    server?.close();
  });
  beforeEach(() => {
    routes = {};
  });

  /** Runs `calls` on both sides and compares everything; returns `{results, files, seen}` of Rust. */
  async function same(calls, { files = {}, env = {}, unordered = false } = {}) {
    sides = [];
    const { rust } = await both(typeof calls === 'function' ? calls : () => calls, {
      env: { AWM_URL: url, ...env },
      setup: (home) => {
        sides.push({ home, seen: [] });
        for (const [path, content] of Object.entries(files)) {
          const file = join(home, path);
          mkdirSync(join(file, '..'), { recursive: true });
          const text = typeof content === 'string' ? content : JSON.stringify(content);
          writeFileSync(file, text.replaceAll('<home>', home));
        }
      },
    });
    const { seen } = sides[0];
    await expect.poll(() => seen.every((r) => 'answered' in r)).toBe(true);
    const rustSeen = unordered ? seen.toSorted((a, b) => a.call.localeCompare(b.call)) : seen;
    const nodeSeen = await golden({ '<url>': url });
    expect(maskNow(rustSeen)).toEqual(nodeSeen);
    expect(maskNow(rust)).toEqual(await golden({ '<url>': url }));
    return { ...rust, seen: rustSeen, calls: rustSeen.map((r) => r.call) };
  }
  const value = (r, i = 0) => r.results[i].value;
  const state = (s) => ({ 'awm/sessions/s1.json': s });
  const saved = (r) => JSON.parse(r.files['awm/sessions/s1.json'].slice(4));

  // The answers of old, broken and absent servers.
  const ODD = [
    [204, undefined],
    [200, ''],
    [200, '[]'],
    [200, '5'],
    [200, '"text"'],
    [200, 'null'],
    [200, '{"a":'],
    [200, '{}'],
    [404, { error: 'Route not found' }],
    [404, { error: 'Agent not found: a1' }],
    [401, { error: 'token' }],
    [500, 'oops'],
  ];

  describe('heartbeat and control', () => {
    it('agentLiveness, heartbeat and heartbeatControl', async () => {
      const paused = { pausedAt: iso(), pauseReason: 'wait', pausedBy: '', stopRequested: 1 };
      for (const answer of [...ODD, [200, paused], [200, { paused: false }], [200, { stopRequested: true }]]) {
        routes['POST /api/agents/a%2F1/heartbeat'] = answer;
        await same([
          ['heartbeatControl', ['a/1']],
          ['agentLiveness', ['a/1.sec']],
          ['heartbeatControl', ['a/1.sec']],
          ['heartbeatControl', ['a/1']],
          ['heartbeat', ['a/1']],
          ['heartbeatControl', ['a/1']],
        ]);
      }
      const none = await same([
        ['agentLiveness', ['']],
        ['agentLiveness', [null]],
        ['heartbeat', ['']],
      ]);
      expect(none.calls).toEqual([]);
      const down = await same([['agentLiveness', ['a1']]], { env: { AWM_URL: 'http://127.0.0.1:9' } });
      expect(value(down)).toBe('unreachable');
    });

    it('the heartbeat sends the token and the secret of the session', async () => {
      routes['POST /api/agents/a1/heartbeat'] = [200, { paused: false }];
      const r = await same(
        [
          ['setCurrentSession', ['s1']],
          ['agentLiveness', ['a1']],
          ['inbox', ['a1']],
        ],
        { files: { ...state({ agentId: 'a1', agentSecret: 'se' }), 'awm/token': 'tok\n' } },
      );
      expect(r.seen[0].headers).toMatchObject({ authorization: 'Bearer tok', 'x-awm-agent-secret': 'se' });
    });

    it('cachedControl and rememberControl', async () => {
      const at = (checkedAt, control) => ({ agentControls: { a1: { control, checkedAt } } });
      const paused = { paused: true };
      await same([
        ['cachedControl', [at(iso(), paused), 'a1', NOW + 5000]],
        ['cachedControl', [at(iso(), paused), 'a1', NOW + 5001]],
        ['cachedControl', [at(iso(), paused), 'a1', NOW + 90_000, 100_000]],
        ['cachedControl', [at(iso(9000), paused), 'a1', NOW]],
        ['cachedControl', [at(iso(), null), 'a1', NOW]],
        ['cachedControl', [at(iso()), 'a1', NOW]],
        ['cachedControl', [at(iso(), paused), 'a2', NOW]],
        ['cachedControl', [at(iso(), paused), '', NOW]],
        ['cachedControl', [at('', paused), 'a1', NOW]],
        ['cachedControl', [at('soon', paused), 'a1', NOW]],
        ['cachedControl', [at(undefined, paused), 'a1', NOW]],
        ['cachedControl', [{ agentControls: { a1: 'x' } }, 'a1', NOW]],
        ['cachedControl', [{ agentControls: null }, 'a1', NOW]],
        ['cachedControl', [{ agentControls: 'x' }, 'a1', NOW]],
        ['cachedControl', [{}, 'a1', NOW]],
      ]);
      await same(
        [
          ['rememberControl', ['s1', 'a1', paused, NOW]],
          ['rememberControl', ['s1', 'a1', null, NOW + 1]],
          ['rememberControl', ['s1', 'a3', paused, NOW]],
          ['rememberControl', ['', 'a3', paused, NOW]],
          ['rememberControl', ['s1', '', paused, NOW]],
          ['rememberControl', ['s2', 'a1', undefined, NOW]],
        ],
        { files: state({ agentControls: { a1: {}, a2: { control: null } }, taskId: 't' }) },
      );
      await same([['rememberControl', ['s1', 'a1', null, NOW]]], { files: state({ agentControls: 5 }) });
    });

    it('agentControlOf asks at most every 5 s and fails open', async () => {
      const fresh = { agentControls: { a1: { control: { paused: true }, checkedAt: iso() } } };
      routes['GET /api/agents/a1'] = [200, { id: 'a1', pausedAt: iso(), pausedBy: 'Ann' }];
      const r = await same(
        [
          ['agentControlOf', ['s1', fresh, 'a1', NOW + 5000]],
          ['agentControlOf', ['s1', fresh, 'a1.x', NOW + 5001]],
          ['agentControlOf', ['s1', fresh, 'a1', NOW + 5001]],
          ['agentControlOf', ['s1', fresh, '', NOW]],
          ['agentControlOf', ['', {}, 'a1', NOW]],
        ],
        { files: state({ agentId: 'a1', agentSecret: 'se' }) },
      );
      expect(r.calls).toHaveLength(3);
      for (const answer of ODD) {
        routes['GET /api/agents/a1'] = answer;
        await same([['agentControlOf', ['s1', {}, 'a1', NOW]]]);
      }
    });

    it('agentControlOf waits 1.5 s, the heartbeat 3 s', async () => {
      routes['GET /api/agents/a1'] = [200, { pausedAt: iso() }, 2000];
      routes['POST /api/agents/a1/heartbeat'] = [200, { paused: true }, 2000];
      const r = await same([
        ['agentControlOf', ['s1', {}, 'a1', NOW]],
        ['agentLiveness', ['a1']],
      ]);
      expect(r.seen.map((s) => s.answered)).toEqual([false, true]);
      expect(r.results.map((x) => x.value)).toEqual([null, 'live']);
    }, 20_000);

    it('an unwritable state file: the same failure', async () => {
      routes['GET /api/agents/a1'] = [200, { pausedAt: iso() }];
      const files = { 'awm/sessions': 'a file, not a directory' };
      const r = await same(
        [
          ['rememberControl', ['s1', 'a1', null, NOW]],
          ['agentControlOf', ['s1', {}, 'a1', NOW]],
          ['settleBroadcasts', ['s1', 'a1', { latestBroadcast: { id: 'm' } }]],
          ['undeliveredAnswers', ['s1', { agentId: 'a1' }]],
        ],
        { files },
      );
      expect(r.results[0]).toEqual({ error: 'fs' });
      expect(value(r, 1)).toBe(null);
    });

    it('heartbeatAncestors: the spawners and the session, at most every 3 min', async () => {
      const input = (home) => ({
        session_id: 's1',
        agent_id: 'agent-child',
        transcript_path: join(home, 'p/s1.jsonl'),
      });
      const files = {
        ...state({ agentId: 'main', agentSecret: 'ms' }),
        'p/s1.jsonl': '',
        'p/s1/subagents/agent-child.meta.json': { parentAgentId: 'mid' },
        'p/s1/subagents/agent-mid.meta.json': { parentAgentId: 'top' },
        'awm/sessions/s1.subagents/mid.json': { agentId: 'orch/1' },
        'awm/sessions/s1.creds/top.json': { agentId: 'orch2', agentName: 'o', agentSecret: 'os' },
      };
      routes['POST /api/agents/orch%2F1/heartbeat'] = [500, 'x'];
      routes['POST /api/agents/orch2/heartbeat'] = [200, {}, 1600];
      routes['POST /api/agents/main/heartbeat'] = [204];
      const main = { agentId: 'main' };
      const r = await same(
        (home) => [
          ['setCurrentSession', ['s1']],
          ['heartbeatAncestors', [input(home), main, NOW]],
          ['heartbeatAncestors', [input(home), main, NOW + 179_999]],
          ['heartbeatAncestors', [input(home), { agentId: 'main.x' }, NOW + 180_000]],
          ['heartbeatAncestors', [input(home), main, NOW - 10_000_000]],
          ['heartbeatAncestors', [{ session_id: 's1' }, main, NOW + 900_000]],
          ['heartbeatAncestors', [{ session_id: 's1', agent_id: 'x' }, {}, NOW + 900_000]],
        ],
        { files, unordered: true },
      );
      expect(value(r, 1)).toEqual(['orch/1', 'orch2', 'main']);
      expect(value(r, 2)).toEqual([]);
      expect(value(r, 3)).toHaveLength(3);
      // Given up after 1 s, and the mark was there before the call.
      const slow = r.seen.find((s) => s.call.includes('orch2'));
      expect(slow).toMatchObject({ answered: false, headers: { 'x-awm-agent-secret': 'os' } });
      expect(Object.keys(slow.files)).toContain('awm/sessions/s1.beats/orch2');
    }, 20_000);

    it('heartbeatAncestors: no mark, no call', async () => {
      const r = await same([['heartbeatAncestors', [{ session_id: 's1', agent_id: 'x' }, { agentId: 'a1' }, NOW]]], {
        files: { 'awm/sessions/s1.beats': 'a file' },
      });
      expect(r.calls).toEqual([]);
    });
  });

  describe('inbox and answers', () => {
    it('inbox', async () => {
      for (const answer of [...ODD, [200, { unread: 2, latest: null }]]) {
        routes['GET /api/agents/a1/inbox'] = answer;
        const broken = answer[1] === '{"a":'; // JSON.parse words its error differently
        if (!broken) await same([['inbox', ['a1.sec']]]);
      }
      await same([['inbox', ['a1']]], { env: { AWM_URL: 'http://127.0.0.1:9' } });
    });

    it('settleBroadcasts', async () => {
      const sum = (more) => ({ unreadDirect: 0, latestBroadcast: { id: 'm1' }, legacy: false, ...more });
      routes['POST /api/agents/a1/inbox/read'] = [200, {}];
      const files = state({ agentId: 'a1', agentSecret: 'se', broadcastDigestId: 'm0' });
      const r = await same(
        [
          ['settleBroadcasts', ['s1', 'a1', sum()]],
          ['settleBroadcasts', ['', 'a1.own', sum({ latestBroadcast: { id: 'm2' } })]],
          ['settleBroadcasts', ['s1', 'a1', sum({ latestBroadcast: { id: null } })]],
        ],
        { files },
      );
      expect(r.seen[0].body).toBe('{"upTo":"m1"}');
      expect(r.seen[0].files['awm/sessions/s1.json']).toContain('"broadcastDigestId": "m1"');
      const quiet = await same(
        [
          ['settleBroadcasts', ['s1', 'a1', null]],
          ['settleBroadcasts', ['s1', 'a1', sum({ latestBroadcast: null })]],
          ['settleBroadcasts', ['s1', 'a1', sum({ legacy: true })]],
          ['settleBroadcasts', ['s1', 'a1', sum({ unreadDirect: 1 })]],
          ['settleBroadcasts', ['s1', '', sum()]],
        ],
        { files },
      );
      expect(quiet.calls).toEqual([]);
      await same([['settleBroadcasts', ['s1', 'a1', sum({ latestBroadcast: {} })]]], { files });
      routes['POST /api/agents/a1/inbox/read'] = [500, 'x'];
      await same([['settleBroadcasts', ['s1', 'a1', sum()]]], { files });
    });

    const SINCE = iso(-60_000);
    const answersCall = `GET /api/agents/a1/answers?since=${encodeURIComponent(SINCE)}`;
    const session = { agentId: 'a1', agentSecret: 'se', answersSeenAt: SINCE, answersDelivered: ['q0'] };

    it('undeliveredAnswers seeds the cursor, then delivers once', async () => {
      const seeded = await same(
        [
          ['undeliveredAnswers', ['s1', { agentId: 'a1' }]],
          ['undeliveredAnswers', ['s1', {}]],
          ['undeliveredAnswers', ['', session]],
        ],
        { files: state({ agentId: 'a1' }) },
      );
      expect(seeded.calls).toEqual([]);
      expect(Date.parse(saved(seeded).answersSeenAt)).toBeGreaterThanOrEqual(STARTED);
      const question = `${'why '.repeat(40)}\n?`;
      const own = { id: 'q1', question, answer: 'a\n b "c" 😀', answeredAt: iso(5), askedByAgentId: 'a1' };
      const rows = [
        [own],
        [{ ...own, answer: 'x'.repeat(700), provisional: 'overturned', recommended: `r${'😀'.repeat(60)}` }],
        [own, { id: 'q2', question: 'b', answer: null, answeredAt: iso(1) }],
        [{ ...own, askedByAgentId: 'a9', askedByName: `n${'😀'.repeat(40)}` }],
        [{ ...own, askedByAgentId: 'a9', provisional: 'pending' }, own, { id: 'q0', answeredAt: iso(99) }],
        [{ id: 'q0', answeredAt: iso(99) }],
        [null, 5, 'x', {}, { id: '' }],
        [{ id: 7, question: 5, answer: { a: 1 }, answeredAt: 5 }, { id: 'q3' }],
        Array.from({ length: 60 }, (_, i) => ({ id: `r${i}`, answeredAt: iso(-i) })),
      ];
      for (const answer of [...ODD, ...rows.map((r) => [200, r])]) {
        routes[answersCall] = answer;
        await same([['undeliveredAnswers', ['s1', session]]], { files: state(session) });
      }
      routes[answersCall] = [200, rows[4]];
      const r = await same([['undeliveredAnswers', ['s1', { ...session, answersDelivered: 'x' }]]], {
        files: state(session),
      });
      expect(value(r)).toContain('asked by your subagent a9');
      expect(saved(r)).toMatchObject({ answersSeenAt: iso(99) });
      const down = await same([['undeliveredAnswers', ['s1', session]]], {
        files: state(session),
        env: { AWM_URL: 'http://127.0.0.1:9' },
      });
      expect(value(down)).toBe('');
    }, 60_000);
  });

  describe('registration', () => {
    const REGISTER = 'POST /api/agents/register';
    const answer = { agentId: 'a1', projectId: 'p1', projectName: 'Proj', agentSecret: 'new', credential: 'issued' };

    it('registerSession', async () => {
      const identity = { rootPath: '/r/ä', repoUrl: 'https://h/x' };
      const answers = [
        ...ODD,
        [200, answer],
        [200, { ...answer, toolTrace: true, credential: 'kept' }],
        [200, { ...answer, credential: 'withheld' }],
        [200, { agentId: 'a1', projectId: 'p1' }],
        [200, { agentId: 'a1', projectId: 'p1', projectName: null, agentSecret: 5, toolTrace: 'yes' }],
        [200, { agentId: '', projectId: '' }],
        [200, { agentId: 'a1', projectId: 5 }],
        [200, { ...answer, agentSecret: 'old' }],
      ];
      for (const a of answers) {
        routes[REGISTER] = a;
        for (const stored of [{}, { agentId: 'a0', agentSecret: 'old', projectName: 'P', x: 1 }]) {
          await same(
            [
              ['registerSession', ['s1', 'Proj', identity]],
              ['agentHeaders', ['a1']],
            ],
            { files: state(stored) },
          );
        }
      }
      routes[REGISTER] = [200, answer];
      const r = await same([['registerSession', ['s1', 'P', { rootPath: '' }]]], {
        files: state({ agentSecret: 'old' }),
      });
      expect(r.seen[0].headers['x-awm-agent-secret']).toBe('old');
      expect(JSON.parse(r.seen[0].body)).toEqual({ name: 'claude-code-s1', project: 'P', protocolVersion: 60 });
      expect(saved(r)).toMatchObject({ agentSecret: 'new', credentialChanged: true, toolTrace: false });
      await same([['registerSession', ['s1', 'P', identity]]], { env: { AWM_URL: 'http://127.0.0.1:9' } });
      // A secret that cannot be a header value.
      await same([['registerSession', ['s1', 'P', identity]]], { files: state({ agentSecret: 'ż' }) });
    }, 120_000);

    const input = (home) => ({ session_id: 's1', cwd: join(home, 'proj') });
    const mine = { agentId: 'a1', projectId: 'p1', agentName: 'me', agentSecret: 'se' };
    const files = { ...state(mine), 'proj/x': '' };
    const heartbeat = 'POST /api/agents/a1/heartbeat';

    it('ensureRegistered keeps a live agent, else registers', async () => {
      routes[REGISTER] = [200, answer];
      const lists = [
        undefined,
        null,
        [],
        [{ id: 'p1', name: 'PROJ' }],
        [{ id: 'p2', name: 'Other', rootPath: '<home>/proj' }],
        [{ id: 'p2', rootPath: '<home>/proj' }],
      ];
      for (const live of [[200, {}], [204], [500, 'x'], [404, { error: 'Agent not found' }]]) {
        routes[heartbeat] = live;
        for (const list of lists) {
          routes['GET /api/projects'] = [200, [{ id: 'p1', name: 'proj' }]];
          await same(
            (home) => {
              const projects = list && JSON.parse(JSON.stringify(list).replaceAll('<home>', home));
              const opts = list === undefined ? {} : { projects };
              return [
                ['ensureRegistered', [input(home), mine, opts]],
                ['ensureRegistered', [input(home), { agentId: 'a1' }, opts]],
              ];
            },
            { files },
          );
        }
      }
    }, 120_000);

    it('ensureRegistered with a known liveness, without a session, without an agent', async () => {
      routes[REGISTER] = [200, answer];
      for (const liveness of ['live', 'none', 'unknown', 'error', 'unreachable']) {
        for (const projects of [[], undefined]) {
          const opts = { liveness, ...(projects && { projects }) };
          await same(
            (home) => [
              ['ensureRegistered', [{ cwd: join(home, 'proj') }, mine, opts]],
              ['ensureRegistered', [input(home), mine, opts]],
            ],
            { files },
          );
        }
      }
      const r = await same([['ensureRegistered', [{ session_id: 's1' }, {}]]]);
      expect(r.calls).toEqual(['GET /api/projects', REGISTER]);
      const down = await same((home) => [['ensureRegistered', [input(home), mine]]], {
        files,
        env: { AWM_URL: 'http://127.0.0.1:9' },
      });
      expect(value(down).status).toBe('unreachable');
    }, 60_000);

    it('ensureRegistered when registering fails: a dead id is forgotten', async () => {
      for (const status of [404, 500]) {
        routes[REGISTER] = [status, { error: 'no' }];
        for (const liveness of ['unknown', 'live']) {
          const r = await same((home) => [['ensureRegistered', [input(home), mine, { projects: [], liveness }]]], {
            files,
          });
          expect('agentId' in saved(r)).toBe(liveness === 'live');
        }
      }
    });

    it('ensureRegistered adopts the agent of a worker', async () => {
      routes[REGISTER] = [200, answer];
      const envs = [
        { AWM_AGENT_ID: ' w1.ws ' },
        { AWM_AGENT_ID: 'w1', AWM_AGENT_SECRET: ' ws2 ', AWM_AGENT_NAME: ' worker ', AWM_PROJECT_ID: ' p9 ' },
        { AWM_AGENT_ID: 'w1' },
        { AWM_AGENT_ID: 'a1' },
        { AWM_AGENT_ID: '  ' },
      ];
      for (const live of [
        [200, {}],
        [500, 'x'],
        [404, { error: 'Agent not found' }],
      ]) {
        routes['POST /api/agents/w1/heartbeat'] = live;
        routes[heartbeat] = [204];
        for (const env of envs) {
          await same(
            (home) => [
              ['ensureRegistered', [input(home), mine]],
              ['agentHeaders', ['w1']],
            ],
            { files, env },
          );
        }
      }
      await same((home) => [['ensureRegistered', [input(home), {}]]], {
        env: { AWM_AGENT_ID: 'w1', AWM_URL: 'http://127.0.0.1:9' },
      });
    }, 60_000);
  });

  describe('subagent steps', () => {
    const input = (home) => ({
      session_id: 's1',
      agent_id: 'sub1',
      agent_type: 'Explore',
      transcript_path: join(home, 'p/s1.jsonl'),
    });
    const SUB = 'awm/sessions/s1.subagents/sub1.json';
    const session = { agentId: 'main', agentSecret: 'ms', taskId: 't/1' };

    it('removeStraySubtask', async () => {
      const sub = { agentId: 'a2', straySubtaskId: 'st/1', taskId: 't', x: { b: 1, a: 2 } };
      for (const answer of [...ODD, [200, { id: 'st' }]]) {
        routes['DELETE /api/subtasks/st%2F1'] = answer;
        for (const mapping of [sub, { ...sub, taskId: 'newer' }, undefined, 'corrupt']) {
          const files = { ...state(session), ...(mapping && { [SUB]: mapping }) };
          await same((home) => [['removeStraySubtask', [input(home), sub]]], { files });
        }
      }
      const { agentId: _, ...anonymous } = sub;
      const r = await same(
        (home) => [
          ['setCurrentSession', ['s1']],
          ['removeStraySubtask', [input(home), anonymous]],
          ['removeStraySubtask', [input(home), { taskId: 't' }]],
        ],
        { files: { ...state(session), [SUB]: anonymous } },
      );
      expect(r.calls).toHaveLength(1);
      expect(r.seen[0].headers).toMatchObject({ 'x-awm-agent-id': 'main', 'x-awm-agent-secret': 'ms' });
      await same((home) => [['removeStraySubtask', [input(home), sub]]], { env: { AWM_URL: 'http://127.0.0.1:9' } });
    }, 120_000);

    const CREATE = 'POST /api/tasks/t%2F1/subtasks';
    const sub = { taskId: null, subtaskId: null, needsStep: true, title: 'Do ä', agentId: 'a2', role: null };

    it('restoreStepSubtask', async () => {
      routes['PATCH /api/subtasks/st1'] = [200, {}];
      for (const answer of [...ODD, [201, [{ id: 'st1' }]], [201, [{ id: 5 }]], [201, { 0: { id: 'st1' } }]]) {
        routes[CREATE] = answer;
        for (const mapping of [sub, undefined]) {
          const files = { ...state(session), ...(mapping && { [SUB]: mapping }) };
          await same((home) => [['restoreStepSubtask', [input(home), sub]]], { files });
        }
      }
      routes[CREATE] = [201, [{ id: 'st1' }]];
      const { title: _t, agentId: _a, ...bare } = sub;
      const r = await same(
        (home) => [
          ['setCurrentSession', ['s1']],
          ['restoreStepSubtask', [input(home), bare]],
          ['restoreStepSubtask', [input(home), bare]],
          ['restoreStepSubtask', [input(home), { taskId: 't' }]],
        ],
        { files: { ...state(session), [SUB]: bare } },
      );
      // Created once; saved before the PATCH, with the lock still held.
      expect(r.calls).toEqual([CREATE, 'PATCH /api/subtasks/st1']);
      expect(r.seen[0].body).toBe('{"titles":["Subagent (Explore)"]}');
      expect(r.seen[1].files[SUB]).toContain('"subtaskId": "st1"');
      expect(Object.keys(r.seen[1].files)).toContain('awm/sessions/s1.subagents/sub1.step.lock');
      routes['PATCH /api/subtasks/st1'] = [500, 'x']; // queued in the outbox
      await same((home) => [['restoreStepSubtask', [input(home), sub]]], { files: { ...state(session), [SUB]: sub } });
    }, 120_000);

    it('restoreStepSubtask without a task or agent only drops the flag', async () => {
      for (const s of [{}, { taskId: 't/1' }, { agentId: 'main' }]) {
        const r = await same((home) => [['restoreStepSubtask', [input(home), sub]]], {
          files: { ...state(s), [SUB]: sub },
        });
        expect(r.calls).toEqual([]);
        expect(r.files[SUB]).not.toContain('needsStep');
      }
    });

    it('restoreStepSubtask uses the task of the subagent that spawned it', async () => {
      routes['POST /api/tasks/tp/subtasks'] = [201, [{ id: 'st1' }]];
      routes['PATCH /api/subtasks/st1'] = [200, {}];
      for (const parent of [
        { taskId: 'tp', agentId: 'ap', verified: true },
        { taskId: 'tp', verified: true },
      ]) {
        const r = await same((home) => [['restoreStepSubtask', [input(home), sub]]], {
          files: {
            ...state(session),
            [SUB]: sub,
            'p/s1/subagents/agent-sub1.meta.json': { parentAgentId: 'par' },
            'awm/sessions/s1.subagents/par.json': parent,
          },
        });
        expect(r.calls[0]).toBe('POST /api/tasks/tp/subtasks');
      }
    });

    it('restoreStepSubtask while another hook holds the lock', async () => {
      const lock = { 'awm/sessions/s1.subagents/sub1.step.lock': '' };
      const r = await same((home) => [['restoreStepSubtask', [input(home), sub]]], {
        files: { ...state(session), ...lock, [SUB]: { ...sub, title: 'theirs' } },
      });
      expect(value(r).title).toBe('theirs');
      expect(r.calls).toEqual([]);
    }, 20_000);
  });

  describe('subtask timers', () => {
    const session = { agentId: 'a1', agentSecret: 'se' };
    const line = (id, at, output) =>
      JSON.stringify({
        type: 'assistant',
        timestamp: iso(at),
        message: { id, model: 'm', usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 3 } },
      });
    const transcript = [line('m0', -9000, 1), line('m1', 1000, 20), line('m2', 61_000, 300), ''].join('\n');
    const files = { ...state(session), 't.jsonl': transcript };
    const step = (subtaskId, status, more) => ({ subtaskId, status, ...more });
    const track = (home, list, now, path = join(home, 't.jsonl')) => [
      'trackSubtaskTransitions',
      ['s1', list, path, { now }],
    ];

    it('sends the seconds and tokens of a finished step', async () => {
      routes['PATCH /api/subtasks/st%2F1'] = [200, {}];
      const r = await same(
        (home) => [
          track(home, [step('st/1', 'in_progress', { effort: null })], NOW),
          track(home, [step('st/1', 'in_progress')], NOW + 1000),
          track(home, [step('st/1', 'blocked')], NOW + 2000),
          track(home, [step('st/1', 'done')], NOW + 60_499),
          track(home, [step('st/1', 'done')], NOW + 70_000),
        ],
        { files },
      );
      expect(r.calls).toEqual(['PATCH /api/subtasks/st%2F1']);
      expect(JSON.parse(r.seen[0].body)).toEqual({
        effort: { seconds: 60, inputTokens: 10, outputTokens: 20, cacheReadTokens: 3, model: 'm' },
      });
      // Taken before the request.
      expect(Object.keys(r.seen[0].files).filter((f) => f.includes('.timers/'))).toEqual([]);
    });

    it('todo, a foreign measurement, a subagent step, odd transitions', async () => {
      const measured = (measuredAt) => ({ effort: { measuredAt } });
      const r = await same(
        (home) => [
          track(home, [step('a', 'in_progress'), step('b', 'in_progress', measured(iso(-5)))], NOW),
          track(home, [step('c', 'in_progress', measured('')), step('d', 'in_progress', { effort: 'x' })], NOW),
          track(home, [step('sub', 'in_progress'), null, 5, {}, step(7, 'done'), step('', 'done'), step('e')], NOW),
          track(home, [step('a', 'todo')], NOW),
          track(home, [step('a', 'done'), step('b', 'done', measured(iso(-5))), step('c', 'done')], NOW + 5000, ''),
          track(home, [step('d', 'done', measured(iso(1)))], NOW + 5000),
          track(home, [], NOW),
          ['trackSubtaskTransitions', ['', [step('a', 'done')], '', { now: NOW }]],
          ['trackSubtaskTransitions', ['s1', null, '', { now: NOW }]],
        ],
        { files: { ...files, 'awm/sessions/s1.subagents/x.json': { subtaskId: 'sub' } } },
      );
      expect(r.calls).toEqual(['PATCH /api/subtasks/b', 'PATCH /api/subtasks/c']);
      expect(r.results.map((x) => x.value)).toEqual([0, 0, 0, 0, 2, 0, 0, 0, 0]);
    });

    it('without a session agent nothing is sent; legacy timers are moved', async () => {
      const legacy = {
        subtaskTimers: { old: { startedAt: iso(-3000) }, gone: { startedAt: iso(-8 * 86_400_000) } },
      };
      const r = await same(
        (home) => [track(home, [step('old', 'done')], NOW), track(home, [step('n', 'in_progress')], NOW)],
        { files: state(legacy) },
      );
      expect(r.calls).toEqual([]);
      const sent = await same((home) => [track(home, [step('old', 'done')], NOW)], {
        files: state({ ...session, ...legacy }),
      });
      expect(sent.seen[0].body).toBe('{"effort":{"seconds":3}}');
    });

    it('flushSubtaskTimers closes every running timer, one after the other', async () => {
      routes['PATCH /api/subtasks/a'] = [500, 'x']; // queued; the next write replays it first and queues behind it
      const timer = (subtaskId, at) => ({ subtaskId, startedAt: iso(at) });
      const timers = {
        'awm/sessions/s1.timers/b.json': timer('b', -1500),
        'awm/sessions/s1.timers/a.json': timer('a', -90_000),
        'awm/sessions/s1.timers/z.json': timer('z', -8 * 86_400_000),
        'awm/sessions/s1.timers/bad.json': '{',
      };
      const r = await same(
        (home) => [
          ['flushSubtaskTimers', ['s1', join(home, 't.jsonl'), { now: NOW }]],
          ['flushSubtaskTimers', ['s1', '', { now: NOW }]],
          ['flushSubtaskTimers', ['', '', { now: NOW }]],
        ],
        { files: { ...files, ...timers } },
      );
      expect(r.calls).toEqual(['PATCH /api/subtasks/a', 'PATCH /api/subtasks/a']);
      expect(value(r)).toBe(2);
    });
  });

  describe('path reservations', () => {
    const call = 'GET /api/projects/p%2F1/paths';
    const rows = [{ pattern: 'a/**', taskId: 't', n: 1.0 }, { pattern: 5 }, null, 'x', { pattern: '' }];

    it('fetchReservations', async () => {
      for (const answer of [...ODD, [200, rows]]) {
        routes[call] = answer;
        await same([['fetchReservations', ['p/1']]]);
      }
      const none = await same([
        ['fetchReservations', ['']],
        ['cachedReservations', ['s1', '', NOW]],
      ]);
      expect(none.calls).toEqual([]);
      await same([['fetchReservations', ['p/1']]], { env: { AWM_URL: 'http://127.0.0.1:9' } });
    });

    it('cachedReservations asks once a minute per session and project', async () => {
      routes[call] = [200, rows];
      routes['GET /api/projects/p2/paths'] = [404, {}];
      const r = await same([
        ['cachedReservations', ['s/1', 'p/1', NOW]],
        ['cachedReservations', ['s/1', 'p/1', NOW + 59_999]],
        ['cachedReservations', ['s/1', 'p/1', NOW + 60_000]],
        ['cachedReservations', ['s/1', 'p2', NOW + 60_000]],
        ['cachedReservations', ['s/1', 'p2', NOW + 60_001]],
        ['cachedReservations', ['', 'p/1', NOW]],
      ]);
      expect(r.calls).toEqual([call, call, 'GET /api/projects/p2/paths', call]);
      const cache = (c) => ({ files: { 'awm/sessions/s1.paths.json': c } });
      for (const c of [
        '{',
        'null',
        { projectId: 'p/1', items: [] },
        { projectId: 'p/1', at: NOW, items: {} },
        { projectId: 'p/1', at: NOW + 5, items: ['kept'] },
      ])
        await same([['cachedReservations', ['s1', 'p/1', NOW]]], cache(c));
    });
  });
});
