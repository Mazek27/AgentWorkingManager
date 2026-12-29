// Hook outbox (queue + replay with the original timestamp), per-repo settings and the agent_id dedupe key.
// In-process tests call lib.mjs directly; end-to-end tests spawn the hook scripts against a fake AWM server.
import { execFileSync, spawn } from 'node:child_process';
import {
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
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireOnce,
  enqueue,
  outboxFailedPath,
  outboxPath,
  outputText,
  readRepoSettings,
  replayOutbox,
  sendOrQueue,
  withOutboxLock,
} from '../hooks/scripts/lib.mjs';
import { argv } from './helpers/command.mjs';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'scripts');
const DOWN_URL = 'http://127.0.0.1:1';

let server;
let fakeUrl;
let routes; // { 'POST /api/tasks/t1/links': (body) => [status, json] }
let requests; // [{ method, url, headers, body }]

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const handler = routes[`${req.method} ${req.url}`];
      const [status, json, delayMs = 0] = handler ? handler(body) : [404, { error: 'not found' }];
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(json === undefined ? '' : JSON.stringify(json));
      }, delayMs);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((r) => server.close(r)));

let awmHome;
beforeEach(() => {
  routes = {};
  requests = [];
  awmHome = mkdtempSync(join(tmpdir(), 'awm-outbox-test-'));
  const saved = { ...process.env };
  Object.assign(process.env, { AWM_HOME: awmHome, AWM_URL: fakeUrl, AWM_TOKEN: '', AWM_DEBUG: '', AWM_DEDUPE_MS: '0' });
  return () => {
    for (const k of ['AWM_HOME', 'AWM_URL', 'AWM_TOKEN', 'AWM_DEBUG', 'AWM_DEDUPE_MS']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(awmHome, { recursive: true, force: true });
  };
});

function runHook(name, payload, { url = fakeUrl, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(join(SCRIPTS, name)), {
      env: {
        ...process.env,
        AWM_URL: url,
        AWM_HOME: awmHome,
        AWM_GH_BIN: join(awmHome, 'no-such-gh'),
        AWM_TOKEN: '',
        AWM_DEBUG: '',
        AWM_DEDUPE_MS: '0',
        CLAUDE_CONFIG_DIR: join(awmHome, 'claude'),
        CLAUDE_PLUGIN_ROOT: '',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, json: stdout.trim() ? JSON.parse(stdout) : null }));
    child.stdin.end(JSON.stringify(payload));
  });
}

function writeState(sid, state) {
  mkdirSync(join(awmHome, 'sessions'), { recursive: true });
  writeFileSync(join(awmHome, 'sessions', `${sid}.json`), JSON.stringify(state));
}

const readLines = (file) =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const outbox = () => readLines(outboxPath());
/** Writes queued without the lock: the pending files, oldest first. */
const pendingFiles = () =>
  existsSync(awmHome)
    ? readdirSync(awmHome)
        .filter((n) => /^outbox\.pending\..*\.jsonl$/.test(n))
        .sort()
    : [];
const pending = () => pendingFiles().flatMap((n) => readLines(join(awmHome, n)));
const failed = () => readLines(outboxFailedPath());

const ago = (ms) => new Date(Date.now() - ms).toISOString();
let seq = 0;
/** One v1 outbox entry (object). */
const entry = (over = {}) => ({
  v: 1,
  id: `e${String(++seq).padStart(15, '0')}`,
  ts: ago(60_000),
  method: 'POST',
  path: '/api/tasks/t1/notes',
  body: { text: `note ${seq}` },
  agentId: 'a1',
  sessionId: 's1',
  ...over,
});
function writeOutbox(entries) {
  mkdirSync(awmHome, { recursive: true });
  writeFileSync(outboxPath(), entries.map((e) => `${typeof e === 'string' ? e : JSON.stringify(e)}\n`).join(''));
}

// ---------------------------------------------------------------------------
// End to end: posttool-links while the server is down, then a later hook replays
// ---------------------------------------------------------------------------

describe('outbox end to end', () => {
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  /** A temp repo with one commit; returns the posttool-links payload for it and the full SHA. */
  function commitPayload(sid) {
    const repo = join(awmHome, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(repo, 'a.txt'), 'a');
    git(repo, 'add', '.');
    const out = git(repo, 'commit', '-m', 'feat: a');
    const sha = git(repo, 'rev-parse', 'HEAD');
    const payload = {
      session_id: sid,
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_use_id: 'tu1',
      cwd: repo,
      tool_input: { command: 'git commit -m "feat: a"' },
      tool_response: { stdout: out, stderr: '', interrupted: false, isImage: false },
    };
    return { payload, sha };
  }

  it('server down: posttool-links queues one line and says so; the next hook replays it with the original time', async () => {
    writeState('o1', { agentId: 'a1', taskId: 't1' });
    const { payload, sha } = commitPayload('o1');
    // "Down" = 503 from the same origin (the queued entries name the server they are meant for, see the url test).
    routes['POST /api/tasks/t1/links'] = () => [503, { error: 'starting' }];
    routes['POST /api/tasks/t1/notes'] = () => [503, { error: 'starting' }];
    const down = await runHook('posttool-links.mjs', payload);
    expect(down.code).toBe(0);
    expect(down.json.hookSpecificOutput.additionalContext).toBe(
      `AWM: server unreachable; commit ${sha.slice(0, 7)} link queued and will be sent when the board is back.`,
    );
    const [queued, ...more] = outbox();
    expect(more).toHaveLength(0);
    expect(queued).toMatchObject({
      v: 1,
      url: fakeUrl,
      method: 'POST',
      path: '/api/tasks/t1/links',
      body: { commits: [sha], files: ['a.txt'] },
      agentId: 'a1',
      sessionId: 'o1',
    });
    expect(queued.id).toMatch(/^[0-9a-f]{16}$/);
    expect(Math.abs(Date.now() - Date.parse(queued.ts))).toBeLessThan(30_000);

    // Still down: a second write is appended after the first.
    writeState('o1', { agentId: 'a1', taskId: 't1' });
    await runHook('precompact-note.mjs', { session_id: 'o1', trigger: 'manual' });
    expect(outbox().map((e) => e.path)).toEqual(['/api/tasks/t1/links', '/api/tasks/t1/notes']);
    const queuedNote = outbox()[1];

    // Server back: the next write replays the queue first, in order, then sends itself.
    requests = [];
    routes['POST /api/tasks/t1/links'] = () => [200, {}];
    routes['POST /api/tasks/t1/notes'] = () => [200, {}];
    await runHook('precompact-note.mjs', { session_id: 'o1', trigger: 'auto' });
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'POST /api/tasks/t1/links',
      'POST /api/tasks/t1/notes',
      'POST /api/tasks/t1/notes',
    ]);
    expect(requests[0].headers['x-awm-original-timestamp']).toBe(queued.ts);
    expect(requests[0].headers['x-awm-agent-id']).toBe('a1');
    expect(requests[0].body).toEqual(queued.body);
    expect(requests[1].headers['x-awm-original-timestamp']).toBe(queuedNote.ts);
    expect(requests[1].body).toEqual(queuedNote.body);
    expect(requests[2].headers['x-awm-original-timestamp']).toBeUndefined();
    expect(requests[2].body.text).toMatch(/^Context compaction \(auto\)/);
    expect(readFileSync(outboxPath(), 'utf8')).toBe('');
  });

  it('any hook that reaches the server replays the outbox after its own work', async () => {
    writeOutbox([entry({ path: '/api/tasks/t1/links', body: { commits: ['abc1234'] } })]);
    writeState('o2', { agentId: 'a1' });
    routes['POST /api/agents/a1/heartbeat'] = () => [200, {}];
    routes['POST /api/tasks/t1/links'] = () => [200, {}];
    await runHook('stop-reminder.mjs', { session_id: 'o2', hook_event_name: 'Stop', stop_hook_active: false });
    const urls = requests.map((r) => r.url);
    expect(urls[0]).toBe('/api/agents/a1/heartbeat');
    expect(urls[urls.length - 1]).toBe('/api/tasks/t1/links');
    expect(readFileSync(outboxPath(), 'utf8')).toBe('');
  });

  it('a PreToolUse hook (push-gate) never replays the outbox after its run; the next PostToolUse hook does', async () => {
    writeOutbox([entry({ path: '/api/tasks/t1/links', body: { commits: ['abc1234'] } })]);
    writeState('o4', { agentId: 'a1', taskId: 't1' });
    routes['GET /api/tasks/t1'] = () => [
      200,
      { id: 't1', projectId: 'p1', title: 'T', status: 'in_progress', openQuestions: 1, subtasks: [] },
    ];
    routes['POST /api/tasks/t1/links'] = () => [200, {}];
    const gate = await runHook('push-gate.mjs', {
      session_id: 'o4',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: 'tu-gate',
      tool_input: { command: 'git push' },
    });
    expect(gate.json.hookSpecificOutput.additionalContext).toContain('1 open question(s)');
    // The task and its project (gates; a 404 here) are read, no queued write is replayed.
    expect(requests.map((r) => r.url)).toEqual(['/api/tasks/t1', '/api/projects/p1']);
    expect(outbox()).toHaveLength(1);

    await runHook('stop-reminder.mjs', { session_id: 'o4', hook_event_name: 'Stop', stop_hook_active: true });
    expect(requests.map((r) => r.url)).toContain('/api/tasks/t1/links');
    expect(outbox()).toEqual([]);
  });

  it('posttool-links: a write queued only because the replay could not run (lock busy) says "queued behind earlier writes"', async () => {
    writeState('o5', { agentId: 'a1', taskId: 't1' });
    const { payload, sha } = commitPayload('o5');
    writeOutbox([entry()]);
    writeFileSync(join(awmHome, 'outbox.lock'), ''); // a fresh lock of another hook process
    routes['POST /api/tasks/t1/links'] = () => [200, {}];
    const res = await runHook('posttool-links.mjs', payload);
    expect(res.json.hookSpecificOutput.additionalContext).toBe(
      `AWM: commit ${sha.slice(0, 7)} link queued behind earlier writes.`,
    );
    expect(requests).toHaveLength(0);
    expect(outbox().map((e) => e.path)).toEqual(['/api/tasks/t1/notes']);
    expect(pending().map((e) => e.path)).toEqual(['/api/tasks/t1/links']);
  });

  it('todo-sync queues its PUT while down', async () => {
    writeState('o3', { agentId: 'a1', taskId: 't1' });
    const todos = [{ content: 'Step', status: 'in_progress' }];
    await runHook(
      'todo-sync.mjs',
      { session_id: 'o3', tool_name: 'TodoWrite', tool_input: { todos } },
      { url: DOWN_URL },
    );
    expect(outbox()).toEqual([
      expect.objectContaining({
        method: 'PUT',
        path: '/api/tasks/t1/subtasks/sync',
        body: { items: [{ title: 'Step', status: 'in_progress' }] },
      }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// replayOutbox / sendOrQueue / enqueue (in-process)
// ---------------------------------------------------------------------------

describe('replayOutbox', () => {
  it('is empty without a file and drains a queue in order', async () => {
    expect(await replayOutbox()).toBe('empty');
    routes['POST /api/tasks/t1/notes'] = () => [200, {}];
    const a = entry();
    const b = entry({ agentId: null });
    writeOutbox([a, b]);
    expect(await replayOutbox()).toBe('drained');
    expect(requests.map((r) => r.body.text)).toEqual([a.body.text, b.body.text]);
    expect(requests[0].headers['x-awm-agent-id']).toBe('a1');
    expect(requests[1].headers['x-awm-agent-id']).toBeUndefined();
    expect(outbox()).toEqual([]);
  });

  it('a 400 moves the entry to the failed file (rejected, status) and the next one is still sent', async () => {
    const bad = entry({ body: { text: '' } });
    const good = entry();
    routes['POST /api/tasks/t1/notes'] = (body) => (body.text ? [200, {}] : [400, { error: 'text: too short' }]);
    writeOutbox([bad, '{not json', good]);
    expect(await replayOutbox()).toBe('drained');
    expect(requests).toHaveLength(2);
    expect(requests[1].body).toEqual(good.body);
    expect(outbox()).toEqual([]);
    const [rejected, unparseable] = failed();
    expect(rejected).toMatchObject({ ...bad, reason: 'rejected', status: 400 });
    expect(rejected.error).toContain('text: too short');
    expect(Number.isNaN(Date.parse(rejected.failedAt))).toBe(false);
    expect(unparseable).toMatchObject({ raw: '{not json', reason: 'rejected' });
  });

  it('an entry older than 24 h is moved to failed (expired) without a request', async () => {
    const old = entry({ ts: ago(25 * 60 * 60 * 1000) });
    writeOutbox([old]);
    expect(await replayOutbox()).toBe('drained');
    expect(requests).toHaveLength(0);
    expect(failed()).toEqual([expect.objectContaining({ id: old.id, reason: 'expired' })]);
  });

  it('a 5xx (or 429) stops the replay and keeps that entry and the rest', async () => {
    const [a, b, c] = [entry(), entry(), entry()];
    routes['POST /api/tasks/t1/notes'] = (body) => (body.text === b.body.text ? [503, { error: 'busy' }] : [200, {}]);
    writeOutbox([a, b, c]);
    expect(await replayOutbox()).toBe('offline');
    expect(requests).toHaveLength(2);
    expect(outbox().map((e) => e.id)).toEqual([b.id, c.id]);
    expect(failed()).toEqual([]);

    routes['POST /api/tasks/t1/notes'] = () => [429, { error: 'slow down' }];
    expect(await replayOutbox()).toBe('offline');
    expect(outbox().map((e) => e.id)).toEqual([b.id, c.id]);
  });

  it('stops at maxEntries (partial)', async () => {
    routes['POST /api/tasks/t1/notes'] = () => [200, {}];
    writeOutbox([entry(), entry(), entry()]);
    expect(await replayOutbox({ maxEntries: 2 })).toBe('partial');
    expect(requests).toHaveLength(2);
    expect(outbox()).toHaveLength(1);
  });

  it('a spent budget gives partial; a request slower than the rest of the budget is cut off (offline, kept)', async () => {
    const [a, b] = [entry(), entry()];
    writeOutbox([a, b]);
    expect(await replayOutbox({ budgetMs: 0 })).toBe('partial');
    expect(requests).toHaveLength(0);

    // The server would answer only after 5 s: the request is cut off at the budget, not waited for. The budget clock
    // is frozen, so load cannot spend the budget before the first request; the request's own timeout (80 ms) still
    // runs in real time. The elapsed bound is loose on purpose; it only has to stay far below the server's delay.
    routes['POST /api/tasks/t1/notes'] = () => [200, {}, 5000];
    const started = Date.now();
    expect(await replayOutbox({ budgetMs: 80, clock: () => 0 })).toBe('offline');
    expect(Date.now() - started).toBeLessThan(2500);
    expect(requests).toHaveLength(1); // the first entry was tried, the second never sent
    expect(outbox().map((e) => e.id)).toEqual([a.id, b.id]);
  });

  it('408 and 401 stop the replay and keep the queue (no dead letters)', async () => {
    for (const status of [408, 401, 403]) {
      const e = entry();
      writeOutbox([e]);
      routes['POST /api/tasks/t1/notes'] = () => [status, { error: 'nope' }];
      expect(await replayOutbox(), String(status)).toBe('offline');
      expect(outbox().map((x) => x.id)).toEqual([e.id]);
    }
    expect(failed()).toEqual([]);
  });

  it('the failed file keeps its newest 1000 lines', async () => {
    mkdirSync(awmHome, { recursive: true });
    writeFileSync(outboxFailedPath(), Array.from({ length: 1000 }, (_, i) => `${JSON.stringify({ n: i })}\n`).join(''));
    const old = entry({ ts: ago(25 * 60 * 60 * 1000) });
    writeOutbox([old]);
    await replayOutbox();
    const lines = failed();
    expect(lines).toHaveLength(1000);
    expect(lines[0]).toEqual({ n: 1 });
    expect(lines[999]).toMatchObject({ id: old.id, reason: 'expired' });
  });

  it("replays only the current server's entries (url = baseUrl(), or none); another server's stay in place and never block", async () => {
    routes['POST /api/tasks/t1/notes'] = () => [200, {}];
    const other = 'http://127.0.0.1:4555';
    const foreignA = entry({ url: other });
    const mine = entry({ url: fakeUrl });
    const legacy = entry(); // written by an older plugin: no url
    const foreignB = entry({ url: other });
    const foreignOld = entry({ url: other, ts: ago(25 * 60 * 60 * 1000) });
    writeOutbox([foreignA, mine, foreignOld, legacy, foreignB]);
    // maxEntries counts only the entries sent: the foreign ones neither block nor use it up.
    expect(await replayOutbox({ maxEntries: 2 })).toBe('drained');
    expect(requests.map((r) => r.body.text)).toEqual([mine.body.text, legacy.body.text]);
    expect(outbox().map((e) => e.id)).toEqual([foreignA.id, foreignB.id]);
    // The 24 h expiry applies to every entry.
    expect(failed()).toEqual([expect.objectContaining({ id: foreignOld.id, reason: 'expired' })]);

    // Only foreign entries left: nothing is sent and a new write of this server goes out directly.
    requests.length = 0;
    expect(await sendOrQueue('/api/tasks/t1/notes', { method: 'POST', body: { text: 'new' } })).toMatchObject({
      status: 'sent',
    });
    expect(requests.map((r) => r.body.text)).toEqual(['new']);
    expect(outbox().map((e) => e.id)).toEqual([foreignA.id, foreignB.id]);
  });

  it("only another server's fresh entries: 'empty' without the lock or a rewrite, and a new write is sent, not queued behind them", async () => {
    routes['POST /api/tasks/t1/notes'] = () => [200, {}];
    const other = 'http://127.0.0.1:4555';
    const [foreignA, foreignB] = [entry({ url: other }), entry({ url: other })];
    writeOutbox([foreignA, foreignB]);
    const before = readFileSync(outboxPath(), 'utf8');
    // A fresh lock held by someone else: a replay that needed it would return 'partial' and queue the write "behind".
    writeFileSync(join(awmHome, 'outbox.lock'), '');
    expect(await replayOutbox()).toBe('empty');
    expect(await sendOrQueue('/api/tasks/t1/notes', { method: 'POST', body: { text: 'new' } })).toMatchObject({
      status: 'sent',
    });
    expect(requests.map((r) => r.body.text)).toEqual(['new']);
    expect(readFileSync(outboxPath(), 'utf8')).toBe(before);
    expect(existsSync(join(awmHome, 'outbox.lock'))).toBe(true);

    // An expired foreign entry is still dead-lettered (it needs the lock: released here).
    rmSync(join(awmHome, 'outbox.lock'));
    const foreignOld = entry({ url: other, ts: ago(25 * 60 * 60 * 1000) });
    writeOutbox([foreignA, foreignOld]);
    expect(await replayOutbox()).toBe('drained');
    expect(outbox().map((e) => e.id)).toEqual([foreignA.id]);
    expect(failed()).toEqual([expect.objectContaining({ id: foreignOld.id, reason: 'expired' })]);
  });

  it('enqueue records the server origin the write is meant for (baseUrl())', () => {
    process.env.AWM_URL = `${fakeUrl}/mcp/`;
    expect(enqueue({ method: 'POST', path: '/api/tasks/t1/notes', body: { text: 'x' } })).toBe(true);
    expect(outbox()).toEqual([expect.objectContaining({ v: 1, url: fakeUrl })]);
  });

  it('the rewrite removes only the lines this run handled (by id) and keeps lines written meanwhile, in file order', async () => {
    const [a, b] = [entry(), entry()];
    const x = entry({ body: { text: 'written by another process' } });
    const c = entry({ body: { text: 'appended during the replay' } });
    writeOutbox([a, b]);
    routes['POST /api/tasks/t1/notes'] = (body) => {
      // While a is in flight, another writer rewrites the file (x in front) and one more line is appended.
      if (body.text === a.body.text) writeOutbox([x, a, b, c]);
      return [200, {}];
    };
    expect(await replayOutbox()).toBe('drained');
    expect(requests.map((r) => r.body.text)).toEqual([a.body.text, b.body.text]);
    expect(outbox().map((e) => e.id)).toEqual([x.id, c.id]);
  });
});

describe('concurrent append during the rewrite', () => {
  it('a write enqueued while a replay holds the lock is never lost: it waits in a pending file and is sent next', async () => {
    const [a, b] = [entry(), entry()];
    writeOutbox([a, b]);
    let enqueued;
    routes['POST /api/tasks/t1/notes'] = (body) => {
      // While a is in flight (lock held by the replay), another hook queues a write: the lock wait times out.
      if (body.text === a.body.text)
        enqueued = enqueue({ method: 'POST', path: '/api/tasks/t1/notes', body: { text: 'meanwhile' } });
      return [200, {}];
    };
    expect(await replayOutbox()).toBe('drained');
    expect(enqueued).toBe(true);
    expect(outbox()).toEqual([]); // the rewrite dropped a and b only
    expect(pending().map((e) => e.body.text)).toEqual(['meanwhile']);
    expect(await replayOutbox()).toBe('drained');
    expect(requests.map((r) => r.body.text)).toEqual([a.body.text, b.body.text, 'meanwhile']);
    expect([...outbox(), ...pending()]).toEqual([]);
  });

  it('writes from other processes during a replay all survive (child processes enqueue while the lock is held)', async () => {
    const a = entry();
    writeOutbox([a]);
    const lib = join(SCRIPTS, 'lib.mjs');
    const child = (i) =>
      new Promise((resolve, reject) => {
        const code = `import(${JSON.stringify(`file://${lib}`)}).then((m) => process.stdout.write(String(m.enqueue({ method: 'POST', path: '/api/tasks/t1/notes', body: { text: 'child ${i}' } }))))`;
        const p = spawn(process.execPath, ['-e', code], {
          env: { ...process.env, AWM_HOME: awmHome, AWM_URL: fakeUrl },
        });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('error', reject);
        p.on('close', () => resolve(out));
      });
    let children;
    routes['POST /api/tasks/t1/notes'] = (body) => {
      if (body.text === a.body.text) children = Promise.all([1, 2, 3, 4].map(child));
      return [200, {}, body.text === a.body.text ? 400 : 0];
    };
    expect(await replayOutbox()).toBe('drained');
    expect(await children).toEqual(['true', 'true', 'true', 'true']);
    const queued = [...outbox(), ...pending()].map((e) => e.body.text).sort();
    expect(queued).toEqual(['child 1', 'child 2', 'child 3', 'child 4']);
  });
});

describe('sendOrQueue', () => {
  it('sends directly with an empty outbox; throws a non-transient 4xx like api()', async () => {
    routes['POST /api/tasks/t1/links'] = () => [200, { ok: true }];
    expect(
      await sendOrQueue('/api/tasks/t1/links', { method: 'POST', body: { commits: ['abc1234'] }, agentId: 'a1' }),
    ).toEqual({
      status: 'sent',
      result: { ok: true },
    });
    expect(requests[0].headers['x-awm-agent-id']).toBe('a1');
    await expect(sendOrQueue('/api/tasks/nope/links', { method: 'POST', body: {} })).rejects.toMatchObject({
      status: 404,
    });
    expect(existsSync(outboxPath())).toBe(false);
  });

  it('a 5xx queues the write with ts = now', async () => {
    routes['PATCH /api/subtasks/s1'] = () => [500, { error: 'boom' }];
    const r = await sendOrQueue('/api/subtasks/s1', {
      method: 'PATCH',
      body: { status: 'done' },
      agentId: 'a1',
      sessionId: 's9',
    });
    expect(r).toEqual({ status: 'queued', reason: 'offline' });
    expect(outbox()).toEqual([
      expect.objectContaining({
        method: 'PATCH',
        path: '/api/subtasks/s1',
        body: { status: 'done' },
        agentId: 'a1',
        sessionId: 's9',
      }),
    ]);
  });

  it('when the replay cannot finish, a new write is queued behind the old ones (no direct send)', async () => {
    const old = entry();
    writeOutbox([old]);
    routes['POST /api/tasks/t1/notes'] = () => [503, { error: 'busy' }];
    const r = await sendOrQueue('/api/tasks/t1/notes', { method: 'POST', body: { text: 'new' }, agentId: 'a1' });
    expect(r).toEqual({ status: 'queued', reason: 'offline' });
    expect(requests).toHaveLength(1); // only the replay attempt
    expect(outbox().map((e) => e.body.text)).toEqual([old.body.text, 'new']);
  });

  it('a fresh foreign lock: no replay without the lock, the new write goes to a pending file and is replayed behind the queue', async () => {
    const old = entry();
    writeOutbox([old]);
    writeFileSync(join(awmHome, 'outbox.lock'), '');
    routes['POST /api/tasks/t1/notes'] = () => [200, {}];
    const r = await sendOrQueue('/api/tasks/t1/notes', { method: 'POST', body: { text: 'new' }, agentId: 'a1' });
    expect(r).toEqual({ status: 'queued', reason: 'behind' });
    expect(requests).toHaveLength(0);
    expect(outbox().map((e) => e.body.text)).toEqual([old.body.text]);
    expect(pending().map((e) => e.body.text)).toEqual(['new']);
    expect(existsSync(join(awmHome, 'outbox.lock'))).toBe(true);

    rmSync(join(awmHome, 'outbox.lock'));
    expect(await replayOutbox()).toBe('drained');
    expect(requests.map((q) => q.body.text)).toEqual([old.body.text, 'new']);
    expect([...outbox(), ...pending()]).toEqual([]);
  });

  it('401 queues; a write that cannot be queued rethrows the original error', async () => {
    routes['POST /api/tasks/t1/links'] = () => [401, { error: 'token required' }];
    expect(await sendOrQueue('/api/tasks/t1/links', { method: 'POST', body: { commits: ['abc1234'] } })).toEqual({
      status: 'queued',
      reason: 'offline',
    });

    routes['POST /api/tasks/t2/notes'] = () => [503, { error: 'busy' }];
    rmSync(outboxPath());
    const huge = { text: 'x'.repeat(70 * 1024) };
    await expect(sendOrQueue('/api/tasks/t2/notes', { method: 'POST', body: huge })).rejects.toMatchObject({
      status: 503,
    });
    expect(existsSync(outboxPath())).toBe(false);
  });

  it('only the four replayable writes are queued; anything else behaves like api()', async () => {
    writeOutbox([entry()]);
    const down = (path, method) => sendOrQueue(path, { method, body: {} });
    routes['POST /api/tasks/t1/subtasks'] = () => [503, { error: 'busy' }];
    await expect(down('/api/tasks/t1/subtasks', 'POST')).rejects.toMatchObject({ status: 503 });
    routes['POST /api/agents/a1/heartbeat'] = () => [500, { error: 'boom' }];
    await expect(down('/api/agents/a1/heartbeat', 'POST')).rejects.toMatchObject({ status: 500 });
    routes['PUT /api/tasks/t1/notes'] = () => [503, { error: 'busy' }];
    await expect(down('/api/tasks/t1/notes', 'PUT')).rejects.toMatchObject({ status: 503 });
    expect(requests.map((r) => r.url)).toEqual([
      '/api/tasks/t1/subtasks',
      '/api/agents/a1/heartbeat',
      '/api/tasks/t1/notes',
    ]);
    expect(outbox()).toHaveLength(1); // no replay, nothing queued
  });
});

describe('enqueue limits', () => {
  it('past 500 lines the oldest move to failed (overflow)', () => {
    const entries = Array.from({ length: 500 }, () => entry());
    writeOutbox(entries);
    expect(enqueue({ method: 'POST', path: '/api/tasks/t1/notes', body: { text: 'newest' } })).toBe(true);
    const lines = outbox();
    expect(lines).toHaveLength(500);
    expect(lines[0].id).toBe(entries[1].id);
    expect(lines[499]).toMatchObject({ body: { text: 'newest' }, agentId: null, sessionId: null });
    expect(failed()).toEqual([expect.objectContaining({ id: entries[0].id, reason: 'overflow' })]);
  });

  it('lock not held: no overflow trim and outbox.jsonl untouched; the next locked enqueue absorbs and trims', () => {
    const entries = Array.from({ length: 500 }, () => entry());
    writeOutbox(entries);
    writeFileSync(join(awmHome, 'outbox.lock'), '');
    const before = readFileSync(outboxPath(), 'utf8');
    expect(enqueue({ method: 'POST', path: '/api/tasks/t1/notes', body: { text: 'unlocked' } })).toBe(true);
    expect(readFileSync(outboxPath(), 'utf8')).toBe(before);
    expect(failed()).toEqual([]);
    expect(pending().map((e) => e.body.text)).toEqual(['unlocked']);

    rmSync(join(awmHome, 'outbox.lock'));
    expect(enqueue({ method: 'POST', path: '/api/tasks/t1/notes', body: { text: 'locked' } })).toBe(true);
    expect(pendingFiles()).toEqual([]);
    const lines = outbox();
    expect(lines).toHaveLength(500);
    expect(lines.slice(-2).map((e) => e.body.text)).toEqual(['unlocked', 'locked']);
    expect(failed().map((e) => e.id)).toEqual([entries[0].id, entries[1].id]);
  });

  it('absorbing pending files skips an entry id that is already queued (crash between append and unlink)', () => {
    const a = entry();
    writeOutbox([a]);
    writeFileSync(join(awmHome, 'outbox.pending.0000000000001-1-aa.jsonl'), `${JSON.stringify(a)}\n`);
    writeFileSync(join(awmHome, 'outbox.pending.0000000000002-1-bb.tmp'), 'half a line'); // not renamed yet: ignored
    expect(enqueue({ method: 'POST', path: '/api/tasks/t1/notes', body: { text: 'next' } })).toBe(true);
    expect(outbox().map((e) => e.body.text)).toEqual([a.body.text, 'next']);
    expect(pendingFiles()).toEqual([]);
    expect(existsSync(join(awmHome, 'outbox.pending.0000000000002-1-bb.tmp'))).toBe(true);
  });

  it('an entry over 64 KiB is not queued', () => {
    expect(enqueue({ method: 'POST', path: '/api/tasks/t1/notes', body: { text: 'x'.repeat(70 * 1024) } })).toBe(false);
    expect(existsSync(outboxPath())).toBe(false);
  });
});

describe('withOutboxLock', () => {
  const lockFile = () => join(awmHome, 'outbox.lock');

  it('holds the lock while fn runs (also async), tells fn so, and releases it afterwards', async () => {
    expect(withOutboxLock((held) => held && existsSync(lockFile()))).toBe(true);
    expect(existsSync(lockFile())).toBe(false);
    const p = withOutboxLock(async (held) => {
      await new Promise((r) => setTimeout(r, 10));
      return held && existsSync(lockFile());
    });
    expect(await p).toBe(true);
    expect(existsSync(lockFile())).toBe(false);
  });

  it('a stale lock (> 30 s) is taken over', () => {
    mkdirSync(awmHome, { recursive: true });
    writeFileSync(lockFile(), '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockFile(), old, old);
    const [held, mtime] = withOutboxLock((h) => [h, statSync(lockFile()).mtimeMs]);
    expect(held).toBe(true);
    expect(Date.now() - mtime).toBeLessThan(10_000);
    expect(existsSync(lockFile())).toBe(false);
  });

  it('a fresh foreign lock: fn(false) still runs after waitMs (fail-open) and the foreign lock stays', () => {
    mkdirSync(awmHome, { recursive: true });
    writeFileSync(lockFile(), '');
    const started = Date.now();
    expect(withOutboxLock((held) => `ran held=${held}`, { waitMs: 60 })).toBe('ran held=false');
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(existsSync(lockFile())).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// readRepoSettings, outputText, acquireOnce agent_id
// ---------------------------------------------------------------------------

describe('readRepoSettings', () => {
  const repo = () => join(awmHome, 'repo');
  const write = (text) => {
    mkdirSync(join(repo(), '.claude'), { recursive: true });
    writeFileSync(join(repo(), '.claude', 'awm.json'), text);
  };

  it('missing file, invalid JSON or a non-object -> {}', () => {
    expect(readRepoSettings(repo())).toEqual({});
    write('{ nope');
    expect(readRepoSettings(repo())).toEqual({});
    write('[1, 2]');
    expect(readRepoSettings(repo())).toEqual({});
    write('"block"');
    expect(readRepoSettings(repo())).toEqual({});
  });

  it('reads a file with a leading UTF-8 BOM (PowerShell 5.1)', () => {
    write(`﻿${JSON.stringify({ gate: 'block' })}`);
    expect(readRepoSettings(repo())).toEqual({ gate: 'block' });
  });

  it('keeps gate "warn" / "block", drops other values, passes unknown keys through', () => {
    write(JSON.stringify({ gate: 'block', project: 'other', hooks: { todoSync: false } }));
    expect(readRepoSettings(repo())).toEqual({ gate: 'block', project: 'other', hooks: { todoSync: false } });
    write(JSON.stringify({ gate: 'nope', extra: 1 }));
    expect(readRepoSettings(repo())).toEqual({ extra: 1 });
  });

  it('dodAutoConfirm: trimmed non-empty strings up to 50 chars, first 20; a non-array is dropped', () => {
    const many = Array.from({ length: 25 }, (_, i) => `k${i}`);
    write(JSON.stringify({ dodAutoConfirm: [' test ', '', '  ', 7, null, 'x'.repeat(51), 'docs', ...many] }));
    expect(readRepoSettings(repo()).dodAutoConfirm).toEqual(['test', 'docs', ...many.slice(0, 18)]);
    write(JSON.stringify({ dodAutoConfirm: [] }));
    expect(readRepoSettings(repo())).toEqual({ dodAutoConfirm: [] });
    write(JSON.stringify({ dodAutoConfirm: 'test', gate: 'warn' }));
    expect(readRepoSettings(repo())).toEqual({ gate: 'warn' });
  });
});

describe('outputText', () => {
  it('joins Bash stdout, passes strings through and stringifies the rest', () => {
    expect(outputText({ stdout: 'out', stderr: 'err' })).toBe('out');
    expect(outputText('plain')).toBe('plain');
    expect(outputText({ a: 1 })).toBe('{"a":1}');
    expect(outputText(undefined)).toBe('""');
  });
});

describe('acquireOnce notification_type', () => {
  it('two Notification events of one session with different notification_type both run; a repeat is skipped', () => {
    process.env.AWM_DEDUPE_MS = '5000';
    const argv = ['node', 'notify.mjs'];
    const base = { session_id: 'sn', hook_event_name: 'Notification' };
    expect(acquireOnce({ ...base, notification_type: 'permission_prompt' }, argv)).toBe(true);
    expect(acquireOnce({ ...base, notification_type: 'idle_prompt' }, argv)).toBe(true);
    expect(acquireOnce({ ...base, notification_type: 'permission_prompt' }, argv)).toBe(false);
  });
});

describe('acquireOnce agent_id', () => {
  it('the same event of two subagents (different agent_id) both run; a repeat of one is skipped', () => {
    process.env.AWM_DEDUPE_MS = '5000';
    const argv = ['node', 'capture-state.mjs'];
    const base = { session_id: 'sa', hook_event_name: 'PostToolUse', tool_use_id: 'tu1' };
    expect(acquireOnce({ ...base, agent_id: 'sub-1' }, argv)).toBe(true);
    expect(acquireOnce({ ...base, agent_id: 'sub-2' }, argv)).toBe(true);
    expect(acquireOnce({ ...base, agent_id: 'sub-1' }, argv)).toBe(false);
    expect(acquireOnce(base, argv)).toBe(true);
  });
});
