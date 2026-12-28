import type { AgentInfo, HttpResponse, On, SessionUsage } from 'claude-code';
import type { Engine } from 'claude-code/testing';
import { describe, expect, mock, test } from 'claude-code/testing';

import type { BoardSnapshot, MonitorAgent, MonitorSession } from '../../types';
import { INTERIM_NOTE, MUTED } from './lib/wake';

// Engine tests of the monitor pane's data side: the test's hooks stand for the
// engine beneath the plugin (clock, env, fs, http, agents, panes, session).

type World = {
  // only the fields the pane reads (AgentInfoLike); the engine's AgentInfo requires many more
  agents: Pick<AgentInfo, 'id' | 'description' | 'type' | 'status'>[];
  placed: boolean;
  opened: string[];
  fetch: (url: string) => HttpResponse | Error;
  files: Record<string, string>;
  usage: SessionUsage;
};

const HOME = '/home/u';
const SESSION = 'sess-1';
const TASK_JSON = {
  id: 'T1',
  key: 'AWM-57',
  title: 'Acceptance criteria checklist',
  status: 'in_progress',
  priority: 'p1',
  subtaskCounts: { done: 6, todo: 2 },
  subtasks: [
    { title: 'a', status: 'done' },
    { title: 'b', status: 'todo' },
  ],
  openQuestions: 1,
  assignedAgent: { name: 'claude-code-1' },
};

const ok = (json: unknown): HttpResponse => ({ status: 200, ok: true, headers: {}, text: JSON.stringify(json) });

function world(on: On): { w: World; clock: ReturnType<typeof mock.clock> } {
  const w: World = {
    agents: [],
    placed: true,
    opened: [],
    fetch: (url) => (url.includes('/inbox') ? ok({ unread: 3 }) : ok(TASK_JSON)),
    files: { [`${HOME}/.awm/sessions/${SESSION}.json`]: JSON.stringify({ taskId: 'T1', agentId: 'A1' }) },
    usage: {
      startedAt: 0,
      context: { window: 200_000, tokens: 76_000, percent: 38 },
      rateLimits: [],
      cost: { usd: 1.84 },
    },
  };
  written = {};
  on('state.set', (_$, e, next) => {
    if (e.plugin === 'awm') written[e.key] = e.value;
    return next(e);
  });
  const clock = mock.clock(on, { now: 1_000 });
  mock.env(on, { HOME });
  on('session.start', (_$, e) => ({ cwd: e.cwd }));
  on('command.register', (_$, e) => ({ value: { command: e.name } }));
  on('session.id', () => ({ value: SESSION }));
  on('session.model', () => ({ value: 'claude-opus-5-5' }));
  on('session.usage', () => ({ value: w.usage }));
  on('ui.log', () => ({ value: undefined }));
  on('ui.open', (_$, e) => {
    w.opened.push(e.id);
    return { value: w.placed ? { isPlaced: true } : { isPlaced: false, reason: 'narrow' } };
  });
  on('ui.panes', () => ({
    value: w.opened.map((id) => ({ id, title: id, isShown: true, isFocused: false, isPlaced: w.placed })),
  }));
  on('agent.list', () => ({ value: w.agents as AgentInfo[] }));
  on('fs.read', (_$, e) => {
    const text = w.files[e.path];
    return text === undefined ? { deny: `ENOENT ${e.path}` } : { value: text };
  });
  on('http.fetch', (_$, e) => {
    const r = w.fetch(e.url);
    return r instanceof Error ? { deny: r.message } : { value: r };
  });
  return { w, clock };
}

// The engine's $ has no state noun: the test watches the plugin's writes from beneath.
let written: Record<string, unknown> = {};
const get = async <T>(_$: Engine, key: string): Promise<T> => written[key] as T;

const MONITOR = {
  command: 'awm:monitor',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 160 },
} as const;
const start = ($: Engine) => $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });

let spawnN = 0;
function spawnInput(description: string) {
  spawnN++;
  return {
    tool_use_id: `tu-${spawnN}`,
    prompt: 'do it',
    description,
    subagentType: 'awm:implementer',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'claude-opus-5-5',
    background: false,
    fork: false,
  } as const;
}

describe('awm monitor', () => {
  test('/awm:monitor opens the pane and records it as placed', async ($, on) => {
    const { w, clock } = world(on);
    await start($);
    await clock.settle();
    const out = await $.command.run(MONITOR);
    expect(out.text).toContain('AWM monitor');
    expect(w.opened).toContain('awm-monitor');
    expect(await get<boolean>($, 'monitorOpen')).toBe(true);
    const session = await get<MonitorSession>($, 'monitorSession');
    expect(session.model).toBe('claude-opus-5-5');
  });

  test('agent.spawn tracks agents; the agent.list tick reconciles the counts', async ($, on) => {
    const { w, clock } = world(on);
    let n = 0;
    on('agent.spawn', (_$, e) =>
      e.description === 'refused' ? { deny: 'no' } : { model: 'sonnet', agentId: `ag-${++n}` },
    );
    await start($);
    await $.command.run(MONITOR);
    await $.agent.spawn(spawnInput('first'));
    await $.agent.spawn(spawnInput('second'));
    await $.agent.spawn(spawnInput('refused')).catch(() => undefined);
    let agents = await get<Record<string, MonitorAgent>>($, 'monitorAgents');
    expect(Object.keys(agents).sort()).toEqual(['ag-1', 'ag-2']);
    expect(agents['ag-1']).toMatchObject({
      status: 'running',
      type: 'awm:implementer',
      description: 'first',
      model: 'sonnet',
    });

    w.agents = [
      { id: 'ag-1', description: 'first', type: 'awm:implementer', status: 'completed' },
      { id: 'ag-2', description: 'second', type: 'awm:implementer', status: 'running' },
      { id: 'ag-3', description: 'scout', type: 'Explore', status: 'idle' },
    ];
    await clock.advance(2_000);
    agents = await get<Record<string, MonitorAgent>>($, 'monitorAgents');
    const by = (s: string) => Object.values(agents).filter((a) => a.status === s).length;
    expect([by('running'), by('idle'), by('completed')]).toEqual([1, 1, 1]);
    expect(agents['ag-1']?.endedAt).toBe(clock.now());
  });

  test('tool.call keeps a ring of the last 12 main-loop calls', async ($, on) => {
    world(on);
    on('tool.call', () => ({ result: 'ok', text: 'ok' }) as never);
    await start($);
    for (let i = 0; i < 14; i++) await $.tool.call({ tool: 'Read', file_path: `/f${i}` } as never);
    const s = await get<MonitorSession>($, 'monitorSession');
    expect(s.tools).toHaveLength(12);
    expect(s.tools.every((t) => t.tool === 'Read' && t.doneAt !== undefined && t.isError === false)).toBe(true);
  });

  test('turn.complete adds usage to the totals and reads context and cost', async ($, on) => {
    world(on);
    on('turn.start', (_$, e) => ({ turnId: e.turnId }));
    on('turn.complete', () => ({ text: '' }));
    await start($);
    const usage = {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 5,
      cache_creation_input_tokens: 1,
      model: 'm',
    };
    await $.turn.start({ text: 'hi', turnId: 't1' });
    expect((await get<MonitorSession>($, 'monitorSession')).turnId).toBe('t1');
    const done = { answer: 'a', durationMs: 5, isAborted: false, reason: 'answer', usage } as const;
    await $.turn.complete({ ...done, turnId: 't1' });
    await $.turn.complete({ ...done, turnId: 't2' });
    // a subagent's turn does not count for the main session
    await $.turn.complete({ ...done, turnId: 't3', agentId: 'ag-9' });
    const s = await get<MonitorSession>($, 'monitorSession');
    expect(s.turnsDone).toBe(2);
    expect(s.turnId).toBeUndefined();
    expect(s.totals).toEqual({ input: 200, output: 40, cacheRead: 10, cacheWrite: 2 });
    expect(s.costUsd).toBe(1.84);
    expect(s.contextPercent).toBe(38);
    expect(s.contextWindow).toBe(200_000);
  });

  test('a failed board fetch keeps the last snapshot with ok: false', async ($, on) => {
    const { w, clock } = world(on);
    await start($);
    await clock.settle();
    let board = await get<BoardSnapshot | null>($, 'monitorBoard');
    expect(board).toMatchObject({
      ok: true,
      inboxUnread: 3,
      task: { taskKey: 'AWM-57', title: 'Acceptance criteria checklist' },
    });

    w.fetch = () => new Error('connect ECONNREFUSED');
    await $.command.run(MONITOR);
    await clock.advance(10_000);
    board = await get<BoardSnapshot | null>($, 'monitorBoard');
    expect(board?.ok).toBe(false);
    expect(board?.error).toContain('ECONNREFUSED');
    expect(board?.task?.title).toBe('Acceptance criteria checklist');
    expect(board?.inboxUnread).toBe(3);
  });

  // ------------------------------------------------------------ lost waits

  const DIR = `${HOME}/.awm/sessions/${SESSION}`;
  const PARK = {
    agentId: 'A9',
    harnessAgentId: 'h9',
    sessionId: SESSION,
    kind: 'command',
    target: 'tests',
    resume: 'go on',
    since: new Date(0).toISOString(),
    deadline: new Date(9e6).toISOString(),
    wakeClaimedAt: null,
  };

  function parkedWorld(on: On, isOn: boolean) {
    const { w, clock } = world(on);
    const sent: { to: string; text: string }[] = [];
    const urls: string[] = [];
    if (isOn) w.files['/repo/.claude/awm.json'] = '{"hooks":{"wake":true}}';
    w.files[`${DIR}.subagents/h9.json`] = JSON.stringify({ agentId: 'A9', taskId: 'T9' });
    w.fetch = (url) => {
      urls.push(url);
      if (url.endsWith('/park/wake')) return ok({ ...PARK, taskId: 'T9', wakeClaimedAt: new Date(1e6).toISOString() });
      if (url.endsWith('/tasks/T9')) return ok({ id: 'T9', status: 'in_progress', parked: [PARK] });
      if (url.endsWith('/agents/A9')) return ok({ id: 'A9', lastSeenAt: new Date(0).toISOString() });
      return url.includes('/inbox') ? ok({ unread: 3 }) : ok(TASK_JSON);
    };
    on('session.root', () => ({ value: '/repo' }));
    on('fs.exists', () => ({ value: true }));
    on('fs.list', () => ({ value: [{ name: 'h9.json', kind: 'file', size: 1, mtimeMs: 0, isLink: false }] }));
    return { clock, sent, urls };
  }

  test('hooks.wake: a refused wake is sent again after the next main-loop turn', async ($, on) => {
    const { clock, sent } = parkedWorld(on, true);
    on('turn.complete', () => ({ text: '' }));
    on('session.send', (_$, e) => {
      sent.push({ to: e.to, text: e.text });
      return sent.length === 1
        ? { isDelivered: false, reason: 'the session was stopped and nobody has sent input since' }
        : { isDelivered: true };
    });
    await start($);
    await clock.advance(11 * 60_000);
    expect(sent.map((m) => m.to)).toEqual(['h9']);
    expect(sent[0]?.text).toContain('> go on');
    const done = { answer: 'a', durationMs: 5, turnId: 't1' } as const;
    await $.turn.complete({ ...done, isAborted: true, reason: 'aborted' });
    await $.turn.complete({ ...done, isAborted: false, reason: 'answer', agentId: 'ag-9' });
    await clock.settle();
    expect(sent).toHaveLength(1);
    await $.turn.complete({ ...done, isAborted: false, reason: 'answer' });
    await clock.settle();
    expect(sent).toHaveLength(2);
  });

  test('without hooks.wake nothing is sent and the parked task is not asked for', async ($, on) => {
    const { clock, sent, urls } = parkedWorld(on, false);
    on('session.send', (_$, e) => {
      sent.push({ to: e.to, text: e.text });
      return { isDelivered: true };
    });
    await start($);
    await clock.advance(11 * 60_000);
    expect(sent).toEqual([]);
    expect(urls.filter((u) => /T9|A9/.test(u))).toEqual([]);
  });

  const report = (text: string) =>
    ({
      agentId: 'h9',
      subagentType: 'awm:implementer',
      provider: { plugin: 'awm', tier: 'user' },
      status: 'completed',
      text,
    }) as const;

  test('hooks.wake: a parked agent\'s "still waiting" note is consumed, its report is delivered', async ($, on) => {
    parkedWorld(on, true);
    on('agent.report', (_$, e) => ({ text: e.text }));
    expect(await $.agent.report(report(INTERIM_NOTE))).toEqual({ consumed: MUTED });
    const real = `Done, after "${INTERIM_NOTE}"`;
    expect(await $.agent.report(report(real))).toMatchObject({ text: real });
  });

  test('a note under a review warning is delivered, also with hooks.wake', async ($, on) => {
    parkedWorld(on, true);
    on('agent.report', (_$, e) => ({ text: e.text, review: 'flagged', warning: 'SECURITY' }));
    expect(await $.agent.report(report(INTERIM_NOTE))).toMatchObject({ text: INTERIM_NOTE });
  });

  test('without hooks.wake the note is delivered and the board is not asked', async ($, on) => {
    const { urls } = parkedWorld(on, false);
    on('agent.report', (_$, e) => ({ text: e.text }));
    expect(await $.agent.report(report(INTERIM_NOTE))).toMatchObject({ text: INTERIM_NOTE });
    expect(urls).toEqual([]);
  });

  // ------------------------------------------------------------- the drawing

  const PANE = (bodyColumns = 90, bodyRows = 40) =>
    ({
      plugin: 'awm',
      surface: 'terminal',
      component: 'Pane',
      requestId: 'awm-monitor',
      props: {
        title: 'AWM monitor',
        isFocused: false,
        bodyColumns,
        placement: 'dock',
        scroll: { offset: 0, bodyRows },
        view: {},
      },
      viewport: { columns: 160, rows: 50, isFullscreen: true },
    }) as const;

  const shown = async (ui: { findAll: (q: { type: string }) => Promise<{ text: string }[]> }) =>
    (await ui.findAll({ type: 'Text' })).map((t) => t.text);

  test('the Pane draws the task, the session and the agent rows, sized to bodyColumns', async ($, on) => {
    const { w, clock } = world(on);
    let n = 0;
    on('agent.spawn', () => ({ model: 'sonnet', agentId: `ag-${++n}` }));
    on('tool.call', () => ({ result: 'ok', text: 'ok' }) as never);
    await start($);
    await clock.settle();
    await $.command.run(MONITOR);
    await $.agent.spawn(spawnInput('Implement board reducer'));
    await $.agent.spawn(spawnInput('Review task'));
    await $.tool.call({ tool: 'Read', file_path: '/f' } as never);
    w.agents = [
      { id: 'ag-1', description: 'Implement board reducer', type: 'awm:implementer', status: 'running' },
      { id: 'ag-2', description: 'Review task', type: 'awm:reviewer', status: 'completed' },
      { id: 'ag-3', description: 'find hook template tests', type: 'Explore', status: 'idle' },
    ];
    await clock.advance(2_000);

    const ui = await $.ui.mount(PANE(90));
    expect(await ui.drawn()).toMatchObject({ type: 'Box' });
    const lines = await shown(ui);
    expect(lines[0]).toContain('AWM-57 Acceptance criteria checklist');
    expect(lines[0]).toContain('in_progress p1');
    expect(lines[1]).toContain('6/8 subtasks · ?1 question · inbox 3');
    expect(lines.some((l) => l.startsWith('Session  claude-opus-5-5'))).toBe(true);
    expect(lines.some((l) => l.startsWith('  tools  Read ✓'))).toBe(true);
    expect(lines).toContain('Subagents  1 running · 1 idle · 1 done');
    expect(lines.some((l) => l.includes('▶ awm:implementer') && l.includes('Implement board reducer'))).toBe(true);
    expect(lines.some((l) => l.includes('◦ Explore') && l.includes('(idle)'))).toBe(true);
    expect(lines.some((l) => l.includes('✓ awm:implementer') && l.includes('Review task'))).toBe(true);
    for (const l of lines) expect(Array.from(l).length).toBeLessThanOrEqual(90);
    await ui.unmount();

    const narrow = await $.ui.mount(PANE(30));
    for (const l of await shown(narrow)) expect(Array.from(l).length).toBeLessThanOrEqual(30);
    await narrow.unmount();

    const short = await $.ui.mount(PANE(90, 6));
    const cut = await shown(short);
    expect(cut).toHaveLength(6);
    expect(cut[5]).toMatch(/… \d+ more/);
  });

  test('the tick bumps monitorTick only while a turn runs or a stale countdown shows', async ($, on) => {
    const { w, clock } = world(on);
    on('turn.start', (_$, e) => ({ turnId: e.turnId }));
    w.fetch = (url) => (url.includes('/inbox') ? ok({ unread: 0 }) : ok(TASK_JSON));
    await start($);
    await clock.settle();
    await $.command.run(MONITOR);
    await clock.advance(4_000);
    expect(written.monitorTick ?? 0).toBe(0); // nothing is clock-driven yet
    await $.turn.start({ text: 'hi', turnId: 't1' });
    await clock.advance(4_000);
    expect(written.monitorTick as number).toBeGreaterThanOrEqual(2);
  });

  test('the Pane says no AWM task claimed without a session state file', async ($, on) => {
    const { w, clock } = world(on);
    w.files = {};
    await start($);
    await clock.settle();
    const ui = await $.ui.mount(PANE());
    const lines = await shown(ui);
    expect(lines[0]).toBe('Task  no AWM task claimed');
    expect(lines).toContain('Session  claude-opus-5-5 · idle');
    expect(lines).toContain('Subagents  none');
    await ui.unmount();
    // plain Box + Text: the same tree validates on every surface
    for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
      const other = await $.ui.mount({ ...PANE(), surface });
      expect((await shown(other))[0]).toBe('Task  no AWM task claimed');
      await other.unmount();
    }
  });

  test('the Pane keeps the last task and says board offline when the fetch fails', async ($, on) => {
    const { w, clock } = world(on);
    await start($);
    await clock.settle();
    w.fetch = () => new Error('connect ECONNREFUSED');
    await $.command.run(MONITOR);
    await clock.advance(10_000);
    const lines = await shown(await $.ui.mount(PANE()));
    expect(lines[0]).toContain('Acceptance criteria checklist');
    expect(lines.some((l) => l.includes('board offline (') && l.includes('ECONNREFUSED'))).toBe(true);
  });
});
