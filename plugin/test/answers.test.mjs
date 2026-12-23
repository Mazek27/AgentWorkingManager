// Answer delivery by hook (CONTRACT "Questions", answer delivery): prompt-context and stop-reminder hand the human's
// answers to the agent's questions into the context once. Child-process hooks against a tiny fake AWM server.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'scripts');

let server;
let fakeUrl;
let routes;
let requests;
let awmHome;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url });
      const handler = routes[`${req.method} ${req.url}`];
      const [status, json] = handler ? handler() : [404, { error: 'not found' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((r) => server.close(r)));

const control = {
  paused: false,
  pauseReason: null,
  pausedBy: null,
  pausedAt: null,
  stopRequested: false,
  stopReason: null,
  stopRequestedAt: null,
};

beforeEach(() => {
  routes = {
    'POST /api/agents/a1/heartbeat': () => [200, control],
    'GET /api/agents/a1/inbox': () => [200, { unread: 0, latest: null }],
  };
  requests = [];
  awmHome = mkdtempSync(join(tmpdir(), 'awm-answers-test-'));
  return () => rmSync(awmHome, { recursive: true, force: true });
});

function runHook(name, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(SCRIPTS, name)], {
      env: {
        ...process.env,
        AWM_URL: fakeUrl,
        AWM_HOME: awmHome,
        AWM_TOKEN: '',
        AWM_DEBUG: '',
        AWM_DEDUPE_MS: '0',
        CLAUDE_CONFIG_DIR: join(awmHome, 'claude'),
        CLAUDE_PLUGIN_ROOT: '',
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

const statePath = (sid) => join(awmHome, 'sessions', `${sid}.json`);
const readState = (sid) => JSON.parse(readFileSync(statePath(sid), 'utf8'));
function writeState(sid, state) {
  mkdirSync(join(awmHome, 'sessions'), { recursive: true });
  writeFileSync(statePath(sid), JSON.stringify(state));
}

const SINCE = '2026-10-28T10:00:00.000Z';
const answersUrl = (since) => `GET /api/agents/a1/answers?since=${encodeURIComponent(since)}`;
const answered = { id: 'q1', question: 'Ship it?', answer: 'yes, ship', answeredAt: '2026-10-28T10:05:00.000Z' };
const prompt = (sid) =>
  runHook('prompt-context.mjs', { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: 'go' });
const stop = (sid) => runHook('stop-reminder.mjs', { session_id: sid, hook_event_name: 'Stop' });

describe('answer delivery', () => {
  it('the first prompt only seeds the cursor; a later prompt delivers the answer once', async () => {
    writeState('an1', { agentId: 'a1', projectId: 'p1', agentName: 'claude-code-an1' });
    const first = await prompt('an1');
    expect(first.json.hookSpecificOutput.additionalContext).not.toMatch(/answered your question/);
    expect(requests.some((r) => r.url.includes('/answers'))).toBe(false);
    expect(typeof readState('an1').answersSeenAt).toBe('string');

    writeState('an1', { ...readState('an1'), answersSeenAt: SINCE });
    routes[answersUrl(SINCE)] = () => [200, [answered]];
    const second = await prompt('an1');
    expect(second.json.hookSpecificOutput.additionalContext).toMatch(
      /answered your question on the board: questionId q1 \('Ship it\?'\) answered: "yes, ship"/,
    );
    expect(readState('an1')).toMatchObject({ answersSeenAt: answered.answeredAt, answersDelivered: ['q1'] });

    // The same row served again is not repeated, by the prompt or the Stop hook.
    routes[answersUrl(answered.answeredAt)] = () => [200, [answered]];
    const third = await prompt('an1');
    expect(third.json.hookSpecificOutput.additionalContext).not.toMatch(/answered your question/);
    expect((await stop('an1')).stdout).toBe('');
  });

  it("names the asking subagent for a subagent's answer", async () => {
    writeState('an4', { agentId: 'a1', projectId: 'p1', answersSeenAt: SINCE });
    routes[answersUrl(SINCE)] = () => [200, [{ ...answered, askedByAgentId: 'c1', askedByName: 'x/sub-1234' }]];
    const res = await stop('an4');
    expect(res.json.reason).toMatch(/questionId q1 \(asked by your subagent x\/sub-1234: 'Ship it\?'\)/);
    expect(res.json.reason).toMatch(/pass it on/);
  });

  it('an overturned provisional decision says what it overturns', async () => {
    writeState('an5', { agentId: 'a1', projectId: 'p1', answersSeenAt: SINCE });
    routes[answersUrl(SINCE)] = () => [
      200,
      [{ ...answered, answer: 'no', provisional: 'overturned', recommended: 'ship' }],
    ];
    expect((await stop('an5')).json.reason).toMatch(/answered: "no" \(overturns your provisional "ship"\)/);
  });

  it('the Stop hook blocks once with a new answer; a server without the route stays silent', async () => {
    writeState('an2', { agentId: 'a1', projectId: 'p1', answersSeenAt: SINCE });
    routes[answersUrl(SINCE)] = () => [200, [answered]];
    const res = await stop('an2');
    expect(res.json.decision).toBe('block');
    expect(res.json.reason).toMatch(/questionId q1/);
    expect((await stop('an2')).stdout).toBe('');

    writeState('an3', { agentId: 'a1', projectId: 'p1', answersSeenAt: SINCE });
    routes[answersUrl(SINCE)] = () => [404, { error: 'not found' }];
    expect((await stop('an3')).stdout).toBe('');
  });

  it('an answer wait_for_answer returned is not delivered again, and the cursor moves past it', async () => {
    writeState('an4', { agentId: 'a1', projectId: 'p1', answersSeenAt: SINCE });
    await runHook('capture-state.mjs', {
      session_id: 'an4',
      tool_name: 'mcp__awm__wait_for_answer',
      tool_input: { questionId: 'q1', agentId: 'a1' },
      tool_response: { questionId: 'q1', taskId: 't1', status: 'answered', answer: 'yes, ship' },
    });
    routes[answersUrl(SINCE)] = () => [200, [answered]];
    expect((await stop('an4')).stdout).toBe('');
    expect(readState('an4').answersSeenAt).toBe(answered.answeredAt);
  });

  it('a pending provisional answer from wait_for_answer does not hide the owner overturning it later', async () => {
    writeState('an5', { agentId: 'a1', projectId: 'p1', answersSeenAt: SINCE });
    await runHook('capture-state.mjs', {
      session_id: 'an5',
      tool_name: 'mcp__awm__wait_for_answer',
      tool_input: { questionId: 'q1', agentId: 'a1' },
      tool_response: { questionId: 'q1', taskId: 't1', status: 'answered', answer: 'a', provisional: 'pending' },
    });
    routes[answersUrl(SINCE)] = () => [200, [{ ...answered, provisional: 'overturned', recommended: 'a' }]];
    expect((await stop('an5')).stdout).toContain('overturns your provisional');
  });
});
