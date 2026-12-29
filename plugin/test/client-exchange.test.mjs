// One AWM_HOME handed back and forth between the Node hooks and the Rust client: what one side wrote, the other reads,
// changes and hands back (state files, locks, timers, the outbox), and the wired hook main of both sides.
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PROBE, viaNode, viaRust } from './helpers/client-probe.mjs';
import { tree } from './helpers/client-state.mjs';
import { argv } from './helpers/command.mjs';

const SCRIPTS = join(import.meta.dirname, '../hooks/scripts');
const LIB = pathToFileURL(join(SCRIPTS, 'lib.mjs')).href;
const NOTES = '/api/tasks/t1/notes';
const HOUR = 60 * 60 * 1000;
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AWM_')));

describe.skipIf(!PROBE)('one AWM_HOME, Node and Rust in turns', () => {
  let server;
  let url;
  let requests = [];
  let answer; // (request) => [status, json], or null: never answered
  let arrived = () => {};
  const homes = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const headers = Object.fromEntries(
          Object.entries(req.headers).filter(([k]) => k.startsWith('x-awm-') || k === 'authorization'),
        );
        const seen = { call: `${req.method} ${req.url}`, headers, body: Buffer.concat(chunks).toString() };
        requests.push(seen);
        arrived();
        const reply = answer(seen);
        if (!reply) return;
        res.writeHead(reply[0], { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply[1]));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${server.address().port}`;
  });
  beforeEach(() => {
    requests = [];
    answer = () => [200, {}];
    arrived = () => {};
  });
  afterAll(() => {
    server?.closeAllConnections();
    server?.close();
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  });

  const newHome = (files = {}) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'awm-client-exchange-')));
    homes.push(home);
    for (const [name, content] of Object.entries(files)) {
      const file = join(home, name);
      mkdirSync(join(file, '..'), { recursive: true });
      const text = typeof content === 'string' ? content : JSON.stringify(content);
      writeFileSync(file, text.replaceAll('<home>', home));
    }
    return home;
  };
  const envOf = (home, over = {}) => ({ HOME: home, AWM_HOME: home, AWM_URL: url, ...over });
  const text = (home, name) => readFileSync(join(home, name), 'utf8');
  const age = (file, ms) => utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));

  /** A side runs library calls in one process of its own: `side.run(home, [[name, args], ...])` -> their values. */
  const values = ({ value, error }) => {
    if (error) throw new Error(error);
    return value.map((r) => {
      if (r.error) throw new Error(r.error);
      return r.value;
    });
  };
  const node = {
    name: 'Node',
    run: async (home, calls) =>
      values(await viaNode('../../test/helpers/client-state.mjs', 'sequence', [calls], { env: envOf(home) })),
    enqueue: async (home, entry) => (await viaNode('outbox.mjs', 'enqueue', [entry], { env: envOf(home) })).value,
    replay: async (home, opts = {}) =>
      (await viaNode('outbox.mjs', 'replayOutbox', [opts], { env: envOf(home) })).value,
    failedLine: async (home) => (await viaNode('outbox.mjs', 'failedWritesLine', [], { env: envOf(home) })).value,
    /** The command that runs one function, for a process to be killed. */
    command: (module, name, args) => [
      process.execPath,
      [join(import.meta.dirname, 'helpers/node-probe.mjs'), module, name, JSON.stringify(args)],
    ],
  };
  const rust = {
    name: 'Rust',
    run: async (home, calls) => values(await viaRust('sequence', [calls], { env: envOf(home) })),
    enqueue: async (home, entry) => (await viaRust('enqueue', [entry], { env: envOf(home) })).value,
    replay: async (home, opts = {}) => (await viaRust('replayOutbox', [opts], { env: envOf(home) })).value[1],
    failedLine: async (home) => (await viaRust('failedWritesLine', [], { env: envOf(home) })).value,
    command: (_module, name, args) => [PROBE, [name, JSON.stringify(args)]],
  };
  const DIRECTIONS = [
    [node, rust],
    [rust, node],
  ];
  const both = (title, fn, timeout) =>
    it.each(DIRECTIONS.map(([a, b]) => [a.name, b.name, a, b]))(
      `${title}: %s first, then %s`,
      (_a, _b, a, b) => fn(a, b),
      timeout,
    );

  /** Starts `name` on `side` and kills the process once its request is here: it dies holding its lock. */
  async function crash(side, home, module, name, args) {
    const reply = answer;
    answer = () => null;
    const here = new Promise((r) => (arrived = r));
    const [exe, argList] = side.command(module, name, args);
    const child = spawn(exe, argList, { env: { ...clean, ...envOf(home) }, stdio: 'ignore' });
    const closed = new Promise((r) => child.on('close', r));
    await Promise.race([here, closed.then((code) => Promise.reject(new Error(`${name} ended early: ${code}`)))]);
    child.kill('SIGKILL');
    await closed;
    answer = reply;
    arrived = () => {};
  }

  describe('state files', () => {
    both('session state: nothing lost, unknown keys and their order kept, null deletes', async (a, b) => {
      const home = newHome();
      const custom = { list: [1, null, 'ä😀'], n: 1.5 };
      await a.run(home, [['saveState', ['s1', { agentId: 'a1', taskId: 't', custom, zeta: false }]]]);
      const [seen, next] = await b.run(home, [
        ['loadState', ['s1']],
        ['saveState', ['s1', { taskId: null, projectId: 'p', alpha: 0 }]],
      ]);
      expect(seen).toMatchObject({ agentId: 'a1', taskId: 't', custom, zeta: false });
      const [back, last] = await a.run(home, [
        ['loadState', ['s1']],
        ['saveState', ['s1', { custom: null, beta: '' }]],
      ]);
      expect(back).toEqual(next);
      const [end] = await b.run(home, [['loadState', ['s1']]]);
      expect(end).toEqual(last);
      expect(Object.keys(end)).toEqual(['agentId', 'zeta', 'updatedAt', 'projectId', 'alpha', 'beta']);
      expect(text(home, 'sessions/s1.json')).toBe(JSON.stringify(end, null, 2));
    });

    both('subagent mapping, credential and step file', async (a, b) => {
      const home = newHome();
      const sub = { agentId: 'a2', taskId: 't', subtaskId: 'st1', later: { deep: [true] } };
      const cred = { agentId: 'a2', agentName: 'n', agentSecret: 'first' };
      await a.run(home, [
        ['saveSubagent', ['s1', 'sub/1', sub]],
        ['saveSubagentCredential', ['s1', 'sub/1', cred]],
        ['saveSubagentStep', ['s1', 'sub/1', { taskId: 't', subtaskId: 'st1' }]],
      ]);
      const got = await b.run(home, [
        ['loadSubagent', ['s1', 'sub/1']],
        ['loadSubagentCredential', ['s1', 'sub/1']],
        ['loadSubagentStep', ['s1', 'sub/1']],
        ['subagentSubtaskIds', ['s1']],
      ]);
      expect(got).toEqual([sub, cred, { taskId: 't', subtaskId: 'st1' }, ['st1']]);
      const changed = { ...got[0], subtaskId: 'st2' };
      await b.run(home, [
        ['saveSubagent', ['s1', 'sub/1', changed]],
        ['saveSubagentCredential', ['s1', 'sub/1', { ...cred, agentSecret: 'second' }]],
        ['saveSubagentStep', ['s1', 'sub/1', { taskId: 't', subtaskId: 'st2' }]],
      ]);
      expect(
        await a.run(home, [
          ['loadSubagent', ['s1', 'sub/1']],
          ['loadSubagentCredential', ['s1', 'sub/1']],
          ['loadSubagentStep', ['s1', 'sub/1']],
          ['subagentSubtaskIds', ['s1']],
          ['removeSubagent', ['s1', 'sub/1']],
        ]),
      ).toEqual([changed, { ...cred, agentSecret: 'second' }, { taskId: 't', subtaskId: 'st2' }, ['st2'], undefined]);
      expect(
        await b.run(home, [
          ['loadSubagent', ['s1', 'sub/1']],
          ['subagentSubtaskIds', ['s1']],
        ]),
      ).toEqual([null, []]);
    });

    both('agent_headers finds the secrets the other side stored', async (a, b) => {
      const home = newHome();
      await a.run(home, [
        ['saveState', ['s1', { agentId: 'main', agentSecret: 'in-state' }]],
        ['saveSubagent', ['s1', 'x', { agentId: 'mapped', agentSecret: 'in-subagent' }]],
        ['saveSubagentCredential', ['s1', 'y', { agentId: 'saved', agentSecret: 'in-creds' }]],
      ]);
      const headers = (id, secret) => ({ 'x-awm-agent-id': id, 'x-awm-agent-secret': secret });
      expect(
        await b.run(home, [
          ['agentHeaders', ['main', 's1']],
          ['agentHeaders', ['mapped', 's1']],
          ['setCurrentSession', ['s1']],
          ['agentHeaders', ['saved']],
        ]),
      ).toEqual([
        headers('main', 'in-state'),
        headers('mapped', 'in-subagent'),
        undefined,
        headers('saved', 'in-creds'),
      ]);
    });

    both(
      'step lock: held by a killed hook it is respected, once old it is taken over',
      async (a, b) => {
        const sub = { needsStep: true, title: 'Do', agentId: 'a2' };
        const input = { session_id: 's1', agent_id: 'sub1' };
        const home = newHome({
          'sessions/s1.json': { agentId: 'main', taskId: 't1' },
          'sessions/s1.subagents/sub1.json': sub,
        });
        const lock = join(home, 'sessions/s1.subagents/sub1.step.lock');
        answer = () => [201, [{ id: 'st1' }]];
        await crash(a, home, 'lib.mjs', 'restoreStepSubtask', [input, sub]);
        expect(existsSync(lock)).toBe(true);
        requests = [];
        const [held] = await b.run(home, [['restoreStepSubtask', [input, sub]]]);
        expect([held, requests]).toEqual([sub, []]);
        expect(existsSync(lock)).toBe(true);
        age(lock, 60_000);
        const [done] = await b.run(home, [['restoreStepSubtask', [input, sub]]]);
        expect(done).toMatchObject({ subtaskId: 'st1', autoSubtask: true });
        expect(requests.map((r) => r.call)).toEqual(['POST /api/tasks/t1/subtasks', 'PATCH /api/subtasks/st1']);
        expect(existsSync(lock)).toBe(false);
        expect((await a.run(home, [['loadSubagent', ['s1', 'sub1']]]))[0]).toEqual(done);
      },
      30_000,
    );

    both('subtask timers: one start, whoever closes it sends the effort once', async (a, b) => {
      const home = newHome({ 'sessions/s1.json': { agentId: 'main', agentSecret: 'ms' } });
      const now = Date.now();
      const track = (id, status, at) => [
        'trackSubtaskTransitions',
        ['s1', [{ subtaskId: id, status }], '', { now: at }],
      ];
      await a.run(home, [track('one', 'in_progress', now - 90_000), track('two', 'in_progress', now - 5000)]);
      const [, timers] = await b.run(home, [
        track('one', 'in_progress', now),
        ['loadSubtaskTimers', ['s1', null, now]],
      ]);
      expect(timers).toEqual({
        one: { startedAt: new Date(now - 90_000).toISOString() },
        two: { startedAt: new Date(now - 5000).toISOString() },
      });
      expect(await b.run(home, [track('one', 'done', now)])).toEqual([1]);
      expect(await a.run(home, [track('one', 'done', now), ['flushSubtaskTimers', ['s1', '', { now }]]])).toEqual([
        0, 1,
      ]);
      expect(requests.map((r) => [r.call, JSON.parse(r.body).effort.seconds, r.headers['x-awm-agent-secret']])).toEqual(
        [
          ['PATCH /api/subtasks/one', 90, 'ms'],
          ['PATCH /api/subtasks/two', 5, 'ms'],
        ],
      );
    });

    both('ancestor beat marks', async (a, b) => {
      const home = newHome({ 'p/s1/subagents/agent-sub1.meta.json': {} });
      const input = { session_id: 's1', agent_id: 'sub1', transcript_path: join(home, 'p/s1.jsonl') };
      const now = Date.now();
      const beat = (at) => ['heartbeatAncestors', [input, { agentId: 'main' }, at]];
      expect(await a.run(home, [beat(now)])).toEqual([['main']]);
      expect(await b.run(home, [beat(now + 60_000), beat(now + 4 * 60_000)])).toEqual([[], ['main']]);
      expect(await a.run(home, [beat(now + 5 * 60_000)])).toEqual([[]]);
      expect(requests).toHaveLength(2);
    });

    both('controls and the answers cursor', async (a, b) => {
      const home = newHome();
      const now = Date.now();
      const paused = {
        paused: true,
        pauseReason: 'why',
        pausedBy: null,
        stopRequested: false,
        stopReason: null,
      };
      await a.run(home, [
        ['rememberControl', ['s1', 'a1', paused, now]],
        ['undeliveredAnswers', ['s1', { agentId: 'a1' }]],
      ]);
      const [state] = await b.run(home, [['loadState', ['s1']]]);
      expect(requests).toEqual([]);
      const at = new Date(Date.now() + 60_000).toISOString();
      answer = () => [200, [{ id: 'q1', question: 'Which?', answer: 'That', answeredAt: at }]];
      const [cached, control, line] = await b.run(home, [
        ['cachedControl', [state, 'a1', now]],
        ['agentControlOf', ['s1', state, 'a1', now]],
        ['undeliveredAnswers', ['s1', { ...state, agentId: 'a1' }]],
        ['rememberControl', ['s1', 'a2', null, now]],
      ]);
      expect([cached, control]).toEqual([paused, paused]);
      expect(line).toContain('questionId q1');
      expect(requests.map((r) => r.call)).toEqual([
        `GET /api/agents/a1/answers?since=${encodeURIComponent(state.answersSeenAt)}`,
      ]);
      const [next] = await a.run(home, [['loadState', ['s1']]]);
      expect(next).toMatchObject({ answersSeenAt: at, answersDelivered: ['q1'] });
      expect(Object.keys(next.agentControls)).toEqual(['a1', 'a2']);
      expect(await a.run(home, [['undeliveredAnswers', ['s1', { ...next, agentId: 'a1' }]]])).toEqual(['']);
    });

    it('a session written by the real capture-state hook, finished by Rust', async () => {
      const home = newHome();
      const hook = (tool, tool_input, result) =>
        new Promise((resolve) => {
          const [exe, ...args] = argv(join(SCRIPTS, 'capture-state.mjs'));
          const child = spawn(exe, args, { env: { ...clean, ...envOf(home) }, stdio: ['pipe', 'ignore', 'inherit'] });
          child.on('close', resolve);
          child.stdin.end(
            JSON.stringify({
              session_id: 's1',
              hook_event_name: 'PostToolUse',
              tool_use_id: tool,
              tool_name: `mcp__plugin_awm_awm__${tool}`,
              tool_input,
              tool_response: [{ type: 'text', text: JSON.stringify(result) }],
            }),
          );
        });
      await hook('register_agent', {}, { agentId: 'a1', agentSecret: 'sec', projectId: 'p', toolTrace: true });
      await hook('update_subtask', { agentId: 'a1.sec' }, { id: 'st1', taskId: 't1', status: 'in_progress' });
      const [state, headers, sent] = await rust.run(home, [
        ['loadState', ['s1']],
        ['agentHeaders', ['a1', 's1']],
        ['trackSubtaskTransitions', ['s1', [{ subtaskId: 'st1', status: 'done' }], '', {}]],
      ]);
      expect(state).toMatchObject({ agentId: 'a1', agentSecret: 'sec', projectId: 'p', taskId: 't1' });
      expect(headers).toEqual({ 'x-awm-agent-id': 'a1', 'x-awm-agent-secret': 'sec' });
      expect(sent).toBe(1);
      expect(requests.map((r) => r.call)).toEqual(['PATCH /api/subtasks/st1']);
    });
  });

  describe('outbox', () => {
    const note = (body) => ({ method: 'POST', path: NOTES, body: { text: body }, agentId: 'a1', sessionId: 's1' });
    const session = { 'sessions/s1.json': { agentId: 'a1', agentSecret: 'sec' } };
    const lines = (home, name = 'outbox.jsonl') =>
      existsSync(join(home, name))
        ? text(home, name)
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];
    const sent = () => requests.map((r) => JSON.parse(r.body).text);
    const pending = (home) => readdirSync(home).filter((n) => n.startsWith('outbox.pending.'));

    both(
      'a replayer killed with the lock: entries wait in pending files, the takeover sends each once, in order',
      async (a, b) => {
        const home = newHome(session);
        await a.enqueue(home, note('one'));
        await b.enqueue(home, note('two'));
        const queued = lines(home);
        await crash(a, home, 'outbox.mjs', 'replayOutbox', [{}]);
        requests = [];
        // The lock of the killed side is fresh: nothing is sent, a new write goes to its own file.
        expect(await b.enqueue(home, note('three'))).toBe(true);
        expect(await b.replay(home)).toBe('partial');
        expect([sent(), pending(home).length, lines(home).length]).toEqual([[], 1, 2]);
        queued.push(...lines(home, pending(home)[0]));
        age(join(home, 'outbox.lock'), 60_000);
        expect(await b.replay(home)).toBe('drained');
        expect(sent()).toEqual(['one', 'two', 'three']);
        expect(requests.map((r) => r.headers)).toEqual(
          queued.map((e) => ({
            'x-awm-agent-id': 'a1',
            'x-awm-agent-secret': 'sec',
            'x-awm-original-timestamp': e.ts,
          })),
        );
        expect([lines(home), pending(home), existsSync(join(home, 'outbox.lock'))]).toEqual([[], [], false]);
        expect(await a.replay(home)).toBe('empty');
      },
      30_000,
    );

    both('crash leftovers: tmp files and an absorbed pending file that was not deleted', async (a, b) => {
      const home = newHome({ ...session, 'outbox.lock': '' });
      await a.enqueue(home, note('one'));
      const [name] = pending(home);
      const content = text(home, name);
      rmSync(join(home, 'outbox.lock'));
      const half = 'outbox.pending.1700000000000-1-deadbeef';
      writeFileSync(join(home, `${half}.tmp`), content.slice(0, 20));
      writeFileSync(join(home, 'outbox.jsonl.1.tmp'), content.slice(0, 20));
      await b.enqueue(home, note('two'));
      writeFileSync(join(home, name), content); // the crash between the append and the delete
      expect(await a.replay(home)).toBe('drained');
      expect(sent()).toEqual(['one', 'two']);
      expect([lines(home), pending(home)]).toEqual([[], [`${half}.tmp`]]);
    });

    both('dead letters and the seen mark are continued by the other side', async (a, b) => {
      const old = { v: 1, id: 'old', ts: new Date(Date.now() - 25 * HOUR).toISOString(), ...note('expired') };
      const home = newHome({ ...session, 'outbox.jsonl': `${JSON.stringify(old)}\n` });
      answer = () => [400, { error: 'no' }];
      await a.enqueue(home, note('refused'));
      expect(await a.replay(home)).toBe('drained');
      expect(await b.failedLine(home)).toContain('AWM: 2 board write(s)');
      expect(await a.failedLine(home)).toBe('');
      const seen = text(home, 'outbox.failed.seen');
      await b.enqueue(home, note('refused too'));
      expect(await b.replay(home)).toBe('drained');
      const failed = lines(home, 'outbox.failed.jsonl');
      expect(failed.map((e) => [e.body.text, e.reason, e.status])).toEqual([
        ['expired', 'expired', undefined],
        ['refused', 'rejected', 400],
        ['refused too', 'rejected', 400],
      ]);
      expect(await a.failedLine(home)).toContain('AWM: 1 board write(s)');
      expect(text(home, 'outbox.failed.seen') > seen).toBe(true);
      expect(await b.failedLine(home)).toBe('');
    });
  });

  describe('the wired hook main', () => {
    // lib.mjs main() with the body of the probe's `api` mode. The first argument names the dedupe lock.
    const MAIN = `
      const lib = await import(${JSON.stringify(LIB)});
      await lib.main(async (input) => {
        if (input.ping) await lib.api(input.ping).catch(() => {});
      });
    `;
    const hookMain = (side, home, input) => {
      const [exe, args] =
        side === node
          ? [process.execPath, ['--input-type=module', '-e', MAIN, '--', '/x/session-start.mjs']]
          : [PROBE, ['run', JSON.stringify(['session-start', 'api'])]];
      return new Promise((resolve, reject) => {
        const child = spawn(exe, args, { env: { ...clean, ...envOf(home) }, stdio: ['pipe', 'ignore', 'inherit'] });
        child.on('error', reject);
        child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${side.name}: exit ${code}`))));
        child.stdin.end(JSON.stringify(input));
      });
    };

    const started = Date.now();
    /** Times of this run, generated ids and the modes of the outbox files (0600 in Rust, the umask in Node). */
    const mask = (v) =>
      JSON.parse(
        JSON.stringify(v)
          .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (at) => (Date.parse(at) >= started ? '<now>' : at))
          .replace(/(\\"id\\":\\")[0-9a-f]{16}/g, '$1<id>')
          .replace(/("outbox[^"]*":")\d{3} /g, '$1'),
      );

    /** The same payload on equal homes; expects the same requests and files and returns them. */
    async function same(input, files = {}) {
      const sides = [];
      for (const side of [node, rust]) {
        const home = newHome(files);
        requests = [];
        await hookMain(side, home, input);
        const left = tree(home, started);
        // The dedupe locks are named after the payload, which holds no path of the home here.
        sides.push(mask({ requests, files: left }));
      }
      expect(sides[1]).toEqual(sides[0]);
      return { ...sides[1], calls: sides[1].requests.map((r) => r.call) };
    }

    const SUB = 'sessions/s1.subagents/sub1.json';
    const sub = { session_id: 's1', agent_id: 'sub1', hook_event_name: 'PostToolUse' };
    const session = { agentId: 'main', agentSecret: 'ms', taskId: 't1' };
    const queued = `${JSON.stringify({
      v: 1,
      id: 'q1',
      ts: new Date(Date.now() - 60_000).toISOString(),
      method: 'POST',
      path: NOTES,
      body: { text: 'queued' },
      agentId: 'main',
      sessionId: 's1',
    })}\n`;
    const withOutbox = { 'sessions/s1.json': session, 'outbox.jsonl': queued };

    it('removes the stray subtask of a subagent', async () => {
      const mapping = { agentId: 'a2', taskId: 't1', subtaskId: 'st1', verified: true, straySubtaskId: 'stray' };
      const r = await same(sub, { 'sessions/s1.json': session, [SUB]: mapping });
      expect(r.calls).toEqual(['DELETE /api/subtasks/stray']);
      expect(r.files[SUB]).not.toContain('straySubtaskId');
    });

    it('restores the step of a subagent', async () => {
      answer = () => [201, [{ id: 'st9' }]];
      const mapping = { agentId: 'a2', needsStep: true, title: 'Do', verified: true };
      const r = await same(sub, { 'sessions/s1.json': session, [SUB]: mapping });
      expect(r.calls).toEqual(['POST /api/tasks/t1/subtasks', 'PATCH /api/subtasks/st9']);
      expect(r.files[SUB]).toContain('st9');
    });

    it('replays the outbox after a body that reached the board, except in PreToolUse', async () => {
      const input = { session_id: 's1', hook_event_name: 'Stop', ping: '/api/health' };
      const reached = await same(input, withOutbox);
      expect(reached.calls).toEqual(['GET /api/health', `POST ${NOTES}`]);
      expect(reached.files['outbox.jsonl']).toBe('');
      const pre = await same({ ...input, hook_event_name: 'PreToolUse' }, withOutbox);
      expect(pre.calls).toEqual(['GET /api/health']);
      const quiet = await same({ session_id: 's1', hook_event_name: 'Stop' }, withOutbox);
      expect(quiet.calls).toEqual([]);
      expect(quiet.files['outbox.jsonl']).toContain('queued');
    });

    both('a second copy of the invocation does nothing', async (a, b) => {
      const home = newHome(withOutbox);
      const input = { session_id: 's1', hook_event_name: 'Stop', ping: '/api/health' };
      await hookMain(a, home, input);
      writeFileSync(join(home, 'outbox.jsonl'), queued);
      requests = [];
      await hookMain(b, home, input);
      expect(requests).toEqual([]);
      expect(text(home, 'outbox.jsonl')).toBe(queued);
    });
  });

  // AWM_CLIENT_BIN: the built `awm-client`; without it `argv` gives the Node script for both sides.
  describe.skipIf(!process.env.AWM_CLIENT_BIN)('subagent-lifecycle', () => {
    const LIFECYCLE = join(SCRIPTS, 'subagent-lifecycle.mjs');
    const lifecycle = (side, home, input) => {
      const [exe, args] = side === node ? [process.execPath, [LIFECYCLE]] : argv(LIFECYCLE);
      return new Promise((resolve, reject) => {
        // The wake of a subagent repeats its start: within 5 s the dedupe would take it for a second copy.
        const env = { ...clean, ...envOf(home, { AWM_DEDUPE_MS: '0' }) };
        const child = spawn(exe, args, { cwd: home, env, stdio: ['pipe', 'pipe', 'inherit'] });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.on('error', reject);
        child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${side.name}: exit ${code}`))));
        child.stdin.end(JSON.stringify({ session_id: 's1', cwd: home, ...input }));
      });
    };
    const call = (id, prompt, type = 'general-purpose') => ({
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_use_id: id,
      tool_input: { prompt, description: `Do ${id}`, subagent_type: type },
    });
    const start = (id, type = 'general-purpose') => ({
      hook_event_name: 'SubagentStart',
      agent_id: id,
      agent_type: type,
    });
    const stop = (id, message) => ({
      hook_event_name: 'SubagentStop',
      agent_id: id,
      agent_type: 'general-purpose',
      last_assistant_message: message,
    });
    const session = {
      'sessions/s1.json': { agentId: 'main', agentSecret: 'ms', taskId: 't1', projectId: 'p', projectName: 'Repo' },
    };
    const board = (seen) => {
      if (seen.call === 'POST /api/agents/register') {
        const id = `id-${JSON.parse(seen.body).name.split('/sub-')[1]}`;
        return [200, { agentId: id, projectId: 'p', credential: 'issued', agentSecret: `secret-${id}` }];
      }
      if (seen.call === 'POST /api/tasks/t1/subtasks') return [201, [{ id: 'st1' }]];
      return [200, {}];
    };
    const as = (id) => ({ 'x-awm-agent-id': id, 'x-awm-agent-secret': `secret-${id}` });

    both('started by one side, handed back and stopped by the other', async (a, b) => {
      const home = newHome(session);
      answer = board;
      await lifecycle(a, home, call('c1', 'Look around'));
      expect(await lifecycle(a, home, start('one'))).toContain('agentId id-one.secret-id-one');
      requests = [];
      const handback = { hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', agent_id: 'one' };
      await lifecycle(b, home, { ...handback, tool_use_id: 'h1', tool_input: { message: 'Found it' } });
      await lifecycle(b, home, stop('one', 'bye'));
      expect(requests.map((r) => [r.call, r.headers])).toEqual([
        ['GET /api/tasks/t1', as('id-one')],
        [`POST ${NOTES}`, as('id-one')],
        ['PATCH /api/subtasks/st1', as('id-one')],
        ['PATCH /api/subtasks/st1', as('id-one')],
      ]);
      const [, note, effort, status] = requests.map((r) => r.body && JSON.parse(r.body));
      expect(note).toEqual({ text: 'Subagent report (general-purpose):\n\nFound it', subtaskId: 'st1' });
      expect([Object.keys(effort.effort), status]).toEqual([['seconds'], { status: 'done' }]);
      expect(readdirSync(join(home, 'sessions/s1.subagents'))).toEqual([]);
      // Started again by the other side: the same step, and the secret the first side saved.
      requests = [];
      await lifecycle(b, home, start('one'));
      expect(requests.map((r) => r.call)).toEqual(['POST /api/agents/register', 'PATCH /api/subtasks/st1']);
      expect(requests[0].headers).toEqual({ 'x-awm-agent-secret': 'secret-id-one' });
    });

    both('parked by one side, woken and closed by the other while the board is down', async (a, b) => {
      const home = newHome(session);
      answer = board;
      await lifecycle(b, home, start('one'));
      await lifecycle(a, home, stop('one', 'AWM-Result: parked\nwaiting'));
      const mapping = () => JSON.parse(text(home, 'sessions/s1.subagents/one.json'));
      expect(mapping()).toHaveProperty('parkedAt');
      await lifecycle(b, home, start('one'));
      expect(mapping()).not.toHaveProperty('parkedAt');
      answer = () => [503, {}];
      await lifecycle(b, home, stop('one', 'AWM-Result: blocked'));
      requests = [];
      answer = board;
      expect(await a.replay(home)).toBe('drained');
      const bodies = requests.map((r) => JSON.parse(r.body));
      expect(requests.map((r) => r.call)).toEqual([
        `POST ${NOTES}`,
        'PATCH /api/subtasks/st1',
        'PATCH /api/subtasks/st1',
      ]);
      expect(bodies.map((x) => Object.keys(x)[0])).toEqual(['text', 'effort', 'status']);
      expect(bodies[2]).toEqual({ status: 'blocked' });
    });

    both('a burst whose starts run on both sides at once: every call is claimed once', async (a, b) => {
      const home = newHome(session);
      answer = board;
      const ids = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
      const side = (i) => (i % 2 ? a : b);
      await Promise.all(ids.map((id, i) => lifecycle(side(i), home, call(id, `AWM-Delegate: task=${id}`))));
      const contexts = await Promise.all(ids.map((id, i) => lifecycle(side(i + (i > 2)), home, start(`s${id}`))));
      for (const context of contexts) expect(context).toContain('several delegated subagents started at once');
      const taken = ids.map((id) => JSON.parse(text(home, `sessions/s1.subagents/s${id}.json`)));
      expect(taken.map((m) => m.taskId).sort()).toEqual(ids);
      expect(taken.every((m) => m.ambiguous && m.delegated)).toBe(true);
    });

    const MARK = 'AWM-Delegate: task=t9';
    it.each([
      ['a step of the current task', [call('c1', 'Look around')], start('one')],
      ['its own task', [call('c1', `${MARK} role=reviewer`)], start('one')],
      ['a delegated step', [call('c1', `${MARK} subtask=st9 role=implementer`)], start('one')],
      ['one of two delegates', [call('c1', MARK), call('c2', `${MARK} subtask=st9`)], start('one')],
      ['a guess next to a delegate', [call('c1', 'Look around'), call('c2', MARK)], start('one')],
      ['a delegate type without a call', [], start('one', 'awm:implementer')],
      ['inbox-digest', [], start('one', 'awm:inbox-digest')],
      ['reviewer', [], start('one', 'awm:reviewer')],
      ['board-review', [], start('one', 'awm:board-review')],
      ['test-runner', [], start('one', 'awm:test-runner')],
      ['a type without tools', [], start('one', 'claude-code-guide')],
      ['a refused registration', [], start('one'), () => [403, {}]],
    ])('both sides say, send and save the same: %s', async (_name, calls, input, register) => {
      answer = (seen) => (register && seen.call.endsWith('/register') ? register() : board(seen));
      const sides = [];
      for (const side of [node, rust]) {
        const home = newHome(session);
        requests = [];
        for (const c of calls) await lifecycle(side, home, c);
        const out = await lifecycle(side, home, input);
        const files = tree(join(home, 'sessions'), 0);
        const masked = JSON.stringify({ out, requests, files })
          .replaceAll(home, '<home>')
          .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<at>');
        sides.push(JSON.parse(masked));
      }
      expect(sides[1]).toEqual(sides[0]);
    });
  });
});
