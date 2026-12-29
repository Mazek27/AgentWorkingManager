// Parallel delegated subagents (AWM-Delegate): each one's mapping, commits and PRs follow its own task, never another
// subagent's or the session's current task. Runs the hook scripts as child processes against a tiny fake AWM server.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '../hooks/scripts/lib.mjs';
import { argv } from './helpers/command.mjs';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'scripts');

let server;
let fakeUrl;
let routes;
let requests;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const handler = routes[`${req.method} ${req.url}`];
      const [status, json] = handler ? handler(body) : [404, { error: 'not found' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(json === undefined ? '' : JSON.stringify(json));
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
  awmHome = mkdtempSync(join(tmpdir(), 'awm-delegate-links-'));
  return () => rmSync(awmHome, { recursive: true, force: true });
});

function runHook(name, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(join(SCRIPTS, name)), {
      env: {
        ...process.env,
        AWM_URL: fakeUrl,
        AWM_HOME: awmHome,
        AWM_GH_BIN: join(awmHome, 'no-such-gh'),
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

const SID = 'pd-session';
const PR = 'https://github.com/o/r/pull/66';
const parent = {
  agentId: 'a1',
  projectId: 'p1',
  projectName: 'MyRepo',
  agentName: 'claude-code-pd0001',
  taskId: 'tParent',
};
const task = (over = {}) => ({ id: 't1', projectId: 'p1', title: 'T', status: 'in_progress', subtasks: [], ...over });
const mcpResult = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
const register = (agentId) => () => [
  200,
  { agentId, projectId: 'p1', projectName: 'MyRepo', protocolVersion: PROTOCOL_VERSION },
];

const sessionsDir = () => join(awmHome, 'sessions');
const readState = () => JSON.parse(readFileSync(join(sessionsDir(), `${SID}.json`), 'utf8'));
function writeState(state) {
  mkdirSync(sessionsDir(), { recursive: true });
  writeFileSync(join(sessionsDir(), `${SID}.json`), JSON.stringify(state));
}
const mappingFile = (id) => join(sessionsDir(), `${SID}.subagents`, `agent-${id}.json`);
const mapping = (id) => JSON.parse(readFileSync(mappingFile(id), 'utf8'));
function writeMapping(id, obj) {
  mkdirSync(dirname(mappingFile(id)), { recursive: true });
  writeFileSync(
    mappingFile(id),
    JSON.stringify({ agentName: 'n', title: 'x', startedAt: new Date().toISOString(), ...obj }),
  );
}

// Claude Code's layout: <project dir>/<sid>.jsonl, the subagents' files in <project dir>/<sid>/subagents/agent-<id>.*.
const sessionTranscript = () => join(awmHome, 'cc-project', `${SID}.jsonl`);
const subDir = () => join(awmHome, 'cc-project', SID, 'subagents');
function writeSubagentFiles(id, { prompt, toolUseId, meta } = {}) {
  mkdirSync(subDir(), { recursive: true });
  if (meta) writeFileSync(join(subDir(), `agent-${id}.meta.json`), JSON.stringify(meta));
  else if (toolUseId)
    writeFileSync(
      join(subDir(), `agent-${id}.meta.json`),
      JSON.stringify({ agentType: 'general-purpose', description: 'd', toolUseId }),
    );
  if (prompt !== undefined) {
    const first = {
      parentUuid: null,
      isSidechain: true,
      agentId: id,
      type: 'user',
      message: { role: 'user', content: prompt },
    };
    const second = {
      isSidechain: true,
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    };
    writeFileSync(join(subDir(), `agent-${id}.jsonl`), `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
  }
}

const preTool = (toolUseId, prompt) =>
  runHook('subagent-lifecycle.mjs', {
    session_id: SID,
    hook_event_name: 'PreToolUse',
    tool_name: 'Agent',
    tool_use_id: toolUseId,
    tool_input: { prompt, subagent_type: 'general-purpose' },
  });
const start = (id) =>
  runHook('subagent-lifecycle.mjs', {
    session_id: SID,
    transcript_path: sessionTranscript(),
    hook_event_name: 'SubagentStart',
    agent_id: id,
    agent_type: 'general-purpose',
  });
const prCreate = (id) => ({
  session_id: SID,
  transcript_path: sessionTranscript(),
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  tool_use_id: `tu-${id}`,
  cwd: awmHome,
  agent_id: id,
  tool_input: { command: 'gh pr create --fill' },
  tool_response: { stdout: `${PR}\n`, stderr: '', interrupted: false, isImage: false },
});

describe('parallel delegated subagents', () => {
  it('SubagentStart claims exactly the Agent call its meta.json names, not the oldest one', async () => {
    writeState(parent);
    routes['POST /api/agents/register'] = register('subB');
    await preTool('toolu_A', 'AWM-Delegate: task=taskA role=implementer\nDo A');
    await preTool('toolu_B', 'AWM-Delegate: task=taskB role=implementer\nDo B');
    writeSubagentFiles('bbbbbbbb11', { toolUseId: 'toolu_B' });
    const res = await start('agent-bbbbbbbb11');
    expect(res.json.hookSpecificOutput.additionalContext).toContain('Your AWM task is #taskB (delegated to you)');
    expect(mapping('bbbbbbbb11')).toMatchObject({
      taskId: 'taskB',
      subtaskId: null,
      delegated: true,
      verified: true,
      title: 'Do B',
    });
    // A's call stays for its own subagent.
    expect(existsSync(join(sessionsDir(), `${SID}.pending`, 'toolu_A.json'))).toBe(true);
  });

  it('SubagentStart without meta takes the delegate marker from the subagent transcript over a guessed call', async () => {
    writeState(parent);
    routes['POST /api/agents/register'] = register('subB');
    await preTool('toolu_A', 'AWM-Delegate: task=taskA\nDo A');
    await preTool('toolu_B', 'AWM-Delegate: task=taskB\nDo B');
    writeSubagentFiles('bbbbbbbb22', { prompt: 'AWM-Delegate: task=taskB role=reviewer\nDo B' });
    const res = await start('agent-bbbbbbbb22');
    expect(res.json.hookSpecificOutput.additionalContext).toContain('Your AWM task is #taskB (delegated to you)');
    expect(mapping('bbbbbbbb22')).toMatchObject({
      taskId: 'taskB',
      delegated: true,
      role: 'reviewer',
      verified: true,
      title: 'Do B',
    });
  });

  it('a swapped mapping is corrected from the subagent prompt: gh pr create links to its own task, the session task stays', async () => {
    writeState(parent);
    // SubagentStart bound B to A's call (no meta and no transcript yet at that moment).
    writeMapping('bbbbbbbb33', {
      subtaskId: null,
      taskId: 'taskA',
      agentId: 'subB',
      delegated: true,
      role: 'implementer',
    });
    writeSubagentFiles('bbbbbbbb33', { prompt: 'AWM-Delegate: task=taskB role=implementer\nDo B' });
    routes['POST /api/tasks/taskB/links'] = () => [200, task({ id: 'taskB' })];
    const res = await runHook('posttool-links.mjs', prCreate('agent-bbbbbbbb33'));
    expect(requests.map((r) => r.url)).toEqual(['/api/tasks/taskB/links']);
    expect(requests[0].headers['x-awm-agent-id']).toBe('subB');
    expect(requests[0].body).toEqual({ prs: [PR] });
    expect(res.json.hookSpecificOutput.additionalContext).toBe('AWM: linked PR #66 to task #taskB.');
    expect(mapping('bbbbbbbb33')).toMatchObject({ taskId: 'taskB', delegated: true, verified: true });
    expect(readState().taskId).toBe('tParent');
  });

  it('a rebound mapping whose subtask the hook created itself: that subtask is deleted once', async () => {
    writeState(parent);
    writeMapping('stray00001', { subtaskId: 'stX', taskId: 'tParent', agentId: 'subS', autoSubtask: true });
    writeSubagentFiles('stray00001', { prompt: 'AWM-Delegate: task=taskB\nDo B' });
    routes['POST /api/tasks/taskB/links'] = () => [200, task({ id: 'taskB' })];
    routes['DELETE /api/subtasks/stX'] = () => [204, undefined];
    await runHook('posttool-links.mjs', prCreate('agent-stray00001'));
    const deletes = requests.filter((r) => r.method === 'DELETE');
    expect(deletes.map((r) => r.url)).toEqual(['/api/subtasks/stX']);
    expect(deletes[0].headers['x-awm-agent-id']).toBe('subS');
    const saved = mapping('stray00001');
    expect(saved).toMatchObject({ taskId: 'taskB', delegated: true, verified: true });
    expect(saved.straySubtaskId).toBeUndefined();
    expect(saved.autoSubtask).toBeUndefined();
    await runHook('posttool-links.mjs', prCreate('agent-stray00001'));
    expect(requests.filter((r) => r.method === 'DELETE')).toHaveLength(1);
  });

  it('a failing delete keeps straySubtaskId and a later hook retries', async () => {
    writeState(parent);
    writeMapping('stray00002', { subtaskId: 'stY', taskId: 'tParent', agentId: 'subS', autoSubtask: true });
    writeSubagentFiles('stray00002', { prompt: 'AWM-Delegate: task=taskB\nDo B' });
    routes['POST /api/tasks/taskB/links'] = () => [200, task({ id: 'taskB' })];
    routes['DELETE /api/subtasks/stY'] = () => [503, { error: 'down' }];
    await runHook('posttool-links.mjs', prCreate('agent-stray00002'));
    expect(mapping('stray00002')).toMatchObject({ taskId: 'taskB', straySubtaskId: 'stY' });
    routes['DELETE /api/subtasks/stY'] = () => [204, undefined];
    await runHook('posttool-links.mjs', prCreate('agent-stray00002'));
    expect(requests.filter((r) => r.method === 'DELETE')).toHaveLength(2);
    expect(mapping('stray00002').straySubtaskId).toBeUndefined();
  });

  it('a rebound mapping that did not create its subtask never sends a delete', async () => {
    writeState(parent);
    writeMapping('stray00003', { subtaskId: 'stZ', taskId: 'tParent', agentId: 'subS' });
    writeSubagentFiles('stray00003', { prompt: 'AWM-Delegate: task=taskB\nDo B' });
    routes['POST /api/tasks/taskB/links'] = () => [200, task({ id: 'taskB' })];
    await runHook('posttool-links.mjs', prCreate('agent-stray00003'));
    expect(requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);
    expect(mapping('stray00003')).toMatchObject({ taskId: 'taskB', verified: true });
    expect(mapping('stray00003').straySubtaskId).toBeUndefined();
  });

  it('a verified mapping is not read again; an unreadable transcript leaves the mapping unverified', async () => {
    writeState(parent);
    writeMapping('eeeeeeee66', { subtaskId: null, taskId: 'taskA', agentId: 'subE', delegated: true, verified: true });
    writeSubagentFiles('eeeeeeee66', { prompt: 'AWM-Delegate: task=taskB\nDo B' });
    routes['POST /api/tasks/taskA/links'] = () => [200, task({ id: 'taskA' })];
    await runHook('posttool-links.mjs', prCreate('agent-eeeeeeee66'));
    expect(requests.map((r) => r.url)).toEqual(['/api/tasks/taskA/links']);

    requests.length = 0;
    writeMapping('ffffffff77', { subtaskId: null, taskId: 'taskA', agentId: 'subF', delegated: true });
    await runHook('posttool-links.mjs', prCreate('agent-ffffffff77'));
    expect(requests.map((r) => r.url)).toEqual(['/api/tasks/taskA/links']);
    expect(mapping('ffffffff77').verified).toBeUndefined();
  });

  it('a delegated mapping whose prompt has no marker falls back to the session task and gets its step subtask back', async () => {
    writeState(parent);
    writeMapping('cccccccc44', {
      subtaskId: null,
      taskId: 'taskA',
      agentId: 'subC',
      delegated: true,
      agentType: 'general-purpose',
    });
    writeSubagentFiles('cccccccc44', { prompt: 'Search the code for X\nand report' });
    routes['POST /api/tasks/tParent/links'] = () => [200, task({ id: 'tParent' })];
    routes['POST /api/tasks/tParent/subtasks'] = () => [201, [{ id: 'stC' }]];
    routes['PATCH /api/subtasks/stC'] = () => [200, {}];
    await runHook('posttool-links.mjs', prCreate('agent-cccccccc44'));
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'POST /api/tasks/tParent/links',
      'POST /api/tasks/tParent/subtasks',
      'PATCH /api/subtasks/stC',
    ]);
    expect(requests[1].body).toEqual({ titles: ['Search the code for X'] });
    expect(requests[1].headers['x-awm-agent-id']).toBe('a1');
    expect(requests[2].body).toEqual({ status: 'in_progress' });
    expect(requests[2].headers['x-awm-agent-id']).toBe('subC');
    const saved = mapping('cccccccc44');
    expect(saved).toMatchObject({
      taskId: 'tParent',
      subtaskId: 'stC',
      autoSubtask: true,
      delegated: false,
      verified: true,
    });
    expect(saved.needsStep).toBeUndefined();
    // Created once: a later hook finds the step in place.
    await runHook('posttool-links.mjs', prCreate('agent-cccccccc44'));
    expect(requests.filter((r) => r.url.endsWith('/subtasks'))).toHaveLength(1);
  });

  it('a failed step restore keeps needsStep and a later hook retries', async () => {
    writeState(parent);
    writeMapping('cccccccc45', { subtaskId: null, taskId: 'taskA', agentId: 'subC', delegated: true });
    writeSubagentFiles('cccccccc45', { prompt: 'Search the code for Y' });
    routes['POST /api/tasks/tParent/links'] = () => [200, task({ id: 'tParent' })];
    routes['POST /api/tasks/tParent/subtasks'] = () => [503, { error: 'down' }];
    await runHook('posttool-links.mjs', prCreate('agent-cccccccc45'));
    expect(mapping('cccccccc45')).toMatchObject({ taskId: null, needsStep: true, title: 'Search the code for Y' });
    routes['POST /api/tasks/tParent/subtasks'] = () => [201, [{ id: 'stD' }]];
    routes['PATCH /api/subtasks/stD'] = () => [200, {}];
    await runHook('posttool-links.mjs', prCreate('agent-cccccccc45'));
    expect(mapping('cccccccc45')).toMatchObject({ taskId: 'tParent', subtaskId: 'stD', autoSubtask: true });
    expect(mapping('cccccccc45').needsStep).toBeUndefined();
  });

  it('a delegate-type mapping whose prompt has no marker gets no step subtask', async () => {
    writeState(parent);
    writeMapping('cccccccc46', {
      subtaskId: null,
      taskId: 'taskA',
      agentId: 'subC',
      delegated: true,
      agentType: 'awm:implementer',
    });
    writeSubagentFiles('cccccccc46', { prompt: 'Implement Z' });
    routes['POST /api/tasks/tParent/links'] = () => [200, task({ id: 'tParent' })];
    await runHook('posttool-links.mjs', prCreate('agent-cccccccc46'));
    expect(requests.map((r) => r.url)).toEqual(['/api/tasks/tParent/links']);
    expect(mapping('cccccccc46')).toMatchObject({ taskId: null, subtaskId: null, delegated: false, verified: true });
    expect(mapping('cccccccc46').needsStep).toBeUndefined();
  });

  it("a delegated subagent's claim_task moves its own mapping, never the session's current task", async () => {
    writeState(parent);
    writeMapping('dddddddd55', { subtaskId: null, taskId: 'taskA', agentId: 'subD', delegated: true, verified: true });
    await runHook('capture-state.mjs', {
      session_id: SID,
      agent_id: 'agent-dddddddd55',
      tool_name: 'mcp__plugin_awm_awm__claim_task',
      tool_input: { taskId: 'taskB', agentId: 'subD' },
      tool_response: mcpResult(task({ id: 'taskB', title: 'B' })),
    });
    expect(mapping('dddddddd55').taskId).toBe('taskB');
    expect(readState()).toMatchObject({ taskId: 'tParent', agentId: 'a1' });
  });
});

// Nested case: orchestrator subagent O spawned implementer subagent I (spawnDepth 2). Claude Code writes I's transcript
// and meta only after SubagentStart, so the start finds no prompt and no pending Agent call and auto-creates a subtask.
describe('nested subagent whose prompt is unreadable at SubagentStart', () => {
  // A non-delegate type (a delegate type such as awm:implementer is saved `unbound`, without a subtask, instead).
  const ID = 'nested0001';
  const stop = () =>
    runHook('subagent-lifecycle.mjs', {
      session_id: SID,
      transcript_path: sessionTranscript(),
      hook_event_name: 'SubagentStop',
      agent_id: `agent-${ID}`,
      agent_type: 'general-purpose',
      last_assistant_message: 'All done',
    });
  const nestedStart = () =>
    runHook('subagent-lifecycle.mjs', {
      session_id: SID,
      transcript_path: sessionTranscript(),
      hook_event_name: 'SubagentStart',
      agent_id: `agent-${ID}`,
      agent_type: 'general-purpose',
    });
  const realMeta = {
    agentType: 'general-purpose',
    worktreePath: '/tmp/wt',
    spawnedWithWorktree: true,
    worktreeBranch: `worktree-agent-${ID}`,
    description: 'Implement step',
    toolUseId: 'toolu_nested1',
    spawnDepth: 2,
    parentAgentId: 'agent-orch000001',
    requestShape: 'background',
    requestNonInteractive: true,
  };
  const deletes = () => requests.filter((r) => r.method === 'DELETE');
  const notes = () => requests.filter((r) => r.method === 'POST' && r.url.endsWith('/notes'));
  const patches = () => requests.filter((r) => r.method === 'PATCH');

  async function startNested() {
    writeState(parent);
    routes['POST /api/agents/register'] = register('subI');
    routes['POST /api/tasks/tParent/subtasks'] = () => [201, [{ id: 'stAuto' }]];
    routes['PATCH /api/subtasks/stAuto'] = () => [200, {}];
    routes['DELETE /api/subtasks/stAuto'] = () => [204, undefined];
    routes['POST /api/tasks/taskI/links'] = () => [200, task({ id: 'taskI' })];
    routes['POST /api/tasks/taskI/notes'] = () => [200, {}];
    routes['POST /api/tasks/tParent/notes'] = () => [200, {}];
    routes['PATCH /api/subtasks/stI'] = () => [200, {}];
    const res = await nestedStart();
    expect(res.json.hookSpecificOutput.additionalContext).toContain('Your step is subtask #stAuto');
    expect(mapping(ID)).toMatchObject({ subtaskId: 'stAuto', taskId: 'tParent', agentId: 'subI', autoSubtask: true });
    expect(mapping(ID).verified).toBeUndefined();
    requests.length = 0;
  }

  it('a hook inside the subagent rebinds to the marker, deletes the auto subtask once; stop reports to the marker subtask', async () => {
    await startNested();
    writeSubagentFiles(ID, { prompt: 'AWM-Delegate: task=taskI subtask=stI role=implementer\nDo it', meta: realMeta });
    await runHook('posttool-links.mjs', prCreate(`agent-${ID}`));
    expect(deletes().map((r) => r.url)).toEqual(['/api/subtasks/stAuto']);
    expect(mapping(ID)).toMatchObject({ taskId: 'taskI', subtaskId: 'stI', delegated: true, verified: true });
    expect(mapping(ID).straySubtaskId).toBeUndefined();

    await stop();
    expect(deletes()).toHaveLength(1);
    expect(notes().map((r) => r.url)).toEqual(['/api/tasks/taskI/notes']);
    expect(notes()[0].body).toMatchObject({ subtaskId: 'stI' });
    expect(notes()[0].body.text).toContain('All done');
    expect(
      patches()
        .filter((r) => r.body.status)
        .map((r) => [r.url, r.body.status]),
    ).toEqual([['/api/subtasks/stI', 'done']]);
    expect(requests.some((r) => r.url.includes('stAuto') && r.method !== 'DELETE')).toBe(false);
    expect(existsSync(mappingFile(ID))).toBe(false);
  });

  it('SubagentStop alone verifies the mapping, deletes the auto subtask and reports to the marker subtask', async () => {
    await startNested();
    writeSubagentFiles(ID, { prompt: 'AWM-Delegate: task=taskI subtask=stI role=implementer\nDo it', meta: realMeta });
    await stop();
    expect(deletes().map((r) => r.url)).toEqual(['/api/subtasks/stAuto']);
    expect(notes().map((r) => r.url)).toEqual(['/api/tasks/taskI/notes']);
    expect(notes()[0].body).toMatchObject({ subtaskId: 'stI' });
    expect(
      patches()
        .filter((r) => r.body.status)
        .map((r) => [r.url, r.body.status]),
    ).toEqual([['/api/subtasks/stI', 'done']]);
    expect(requests.some((r) => r.url.includes('stAuto') && r.method !== 'DELETE')).toBe(false);
    expect(existsSync(mappingFile(ID))).toBe(false);
  });

  it('a marker naming only a task: stop deletes the auto subtask, writes no report and removes the mapping', async () => {
    await startNested();
    writeSubagentFiles(ID, { prompt: 'AWM-Delegate: task=taskI role=implementer\nDo it', meta: realMeta });
    await stop();
    expect(deletes().map((r) => r.url)).toEqual(['/api/subtasks/stAuto']);
    expect(notes()).toHaveLength(0);
    expect(patches()).toHaveLength(0);
    expect(existsSync(mappingFile(ID))).toBe(false);
  });

  it('a nested subagent without any marker keeps its auto subtask and closes it with the report', async () => {
    await startNested();
    writeSubagentFiles(ID, { prompt: 'Search the code for X', meta: realMeta });
    await stop();
    expect(deletes()).toHaveLength(0);
    expect(notes().map((r) => r.url)).toEqual(['/api/tasks/tParent/notes']);
    expect(notes()[0].body).toMatchObject({ subtaskId: 'stAuto' });
    expect(
      patches()
        .filter((r) => r.body.status)
        .map((r) => [r.url, r.body.status]),
    ).toEqual([['/api/subtasks/stAuto', 'done']]);
    expect(existsSync(mappingFile(ID))).toBe(false);
  });
});

// The subagent start context is the short, self-sufficient variant: identity, its task or step, five rules and a
// pointer to awm://guide (no project notes, task list or protocol block).
describe('SubagentStart context size', () => {
  const CAP = 1536;
  const RULES = ['heartbeat', 'update_subtask', 'add_note', 'add_links', 'handoff'];
  const check = (ctx) => {
    expect(Buffer.byteLength(ctx, 'utf8')).toBeLessThan(CAP);
    for (const word of [...RULES, 'awm://guide']) expect(ctx).toContain(word);
  };
  const ctxOf = (res) => res.json.hookSpecificOutput.additionalContext;

  it('a delegated task', async () => {
    writeState(parent);
    routes['POST /api/agents/register'] = register('subT');
    await preTool('toolu_T', 'AWM-Delegate: task=taskT role=implementer\nDo T');
    writeSubagentFiles('tttttttt11', { toolUseId: 'toolu_T' });
    const ctx = ctxOf(await start('agent-tttttttt11'));
    expect(ctx).toContain('taskT');
    check(ctx);
  });

  it('a delegated subtask', async () => {
    writeState(parent);
    routes['POST /api/agents/register'] = register('subS');
    await preTool('toolu_S', 'AWM-Delegate: task=taskS subtask=stS role=implementer\nDo S');
    writeSubagentFiles('ssssssss11', { toolUseId: 'toolu_S' });
    routes['PATCH /api/subtasks/stS'] = () => [200, {}];
    const ctx = ctxOf(await start('agent-ssssssss11'));
    expect(ctx).toContain('stS');
    check(ctx);
  });

  it('an auto step', async () => {
    writeState(parent);
    routes['POST /api/agents/register'] = register('subA');
    routes['POST /api/tasks/tParent/subtasks'] = () => [201, [{ id: 'stAuto' }]];
    routes['PATCH /api/subtasks/stAuto'] = () => [200, {}];
    await preTool('toolu_U', 'Explore the repo');
    writeSubagentFiles('uuuuuuuu11', { toolUseId: 'toolu_U' });
    const ctx = ctxOf(await start('agent-uuuuuuuu11'));
    expect(ctx).toContain('stAuto');
    check(ctx);
  });
});
