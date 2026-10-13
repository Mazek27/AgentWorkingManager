import { describe, expect, mock, test } from 'claude-code/testing'
import type { AgentInfo, HttpResponse, On, SessionUsage } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import type { BoardSnapshot, MonitorAgent, MonitorSession } from '../../types'

// Engine tests of the monitor pane's data side: the test's hooks stand for the
// engine beneath the plugin (clock, env, fs, http, agents, panes, session).

type World = {
  agents: AgentInfo[]
  placed: boolean
  opened: string[]
  fetch: (url: string) => HttpResponse | Error
  files: Record<string, string>
  usage: SessionUsage
}

const HOME = '/home/u'
const SESSION = 'sess-1'
const TASK_JSON = {
  id: 'T1',
  key: 'AWM-57',
  title: 'Acceptance criteria checklist',
  status: 'in_progress',
  priority: 'p1',
  subtaskCounts: { done: 6, todo: 2 },
  subtasks: [{ title: 'a', status: 'done' }, { title: 'b', status: 'todo' }],
  openQuestions: 1,
  assignedAgent: { name: 'claude-code-1' },
}

const ok = (json: unknown): HttpResponse => ({ status: 200, ok: true, headers: {}, text: JSON.stringify(json) })

function world(on: On): { w: World; clock: ReturnType<typeof mock.clock> } {
  const w: World = {
    agents: [],
    placed: true,
    opened: [],
    fetch: (url) => (url.includes('/inbox') ? ok({ unread: 3 }) : ok(TASK_JSON)),
    files: { [`${HOME}/.awm/sessions/${SESSION}.json`]: JSON.stringify({ taskId: 'T1', agentId: 'A1' }) },
    usage: { startedAt: 0, context: { window: 200_000, tokens: 76_000, percent: 38 }, rateLimits: [], cost: { usd: 1.84 } },
  }
  written = {}
  on('state.set', (_$, e, next) => {
    if (e.plugin === 'awm') written[e.key] = e.value
    return next(e)
  })
  const clock = mock.clock(on, { now: 1_000 })
  mock.env(on, { HOME })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('session.id', () => ({ value: SESSION }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: w.usage }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.open', (_$, e) => {
    w.opened.push(e.id)
    return { value: w.placed ? { isPlaced: true } : { isPlaced: false, reason: 'narrow' } }
  })
  on('ui.panes', () => ({
    value: w.opened.map((id) => ({ id, title: id, isShown: true, isFocused: false, isPlaced: w.placed })),
  }))
  on('agent.list', () => ({ value: w.agents }))
  on('fs.read', (_$, e) => {
    const text = w.files[e.path]
    return text === undefined ? { deny: `ENOENT ${e.path}` } : { value: text }
  })
  on('http.fetch', (_$, e) => {
    const r = w.fetch(e.url)
    return r instanceof Error ? { deny: r.message } : { value: r }
  })
  return { w, clock }
}

// The engine's $ has no state noun: the test watches the plugin's writes from beneath.
let written: Record<string, unknown> = {}
const get = async <T>(_$: Engine, key: string): Promise<T> => written[key] as T

const MONITOR = {
  command: 'monitor',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 160 },
} as const
const start = ($: Engine) => $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

let spawnN = 0
function spawnInput(description: string) {
  spawnN++
  return {
    tool_use_id: `tu-${spawnN}`,
    prompt: 'do it',
    description,
    subagentType: 'awm:implementer',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'claude-opus-5-5',
    background: false,
    fork: false,
  } as const
}

describe('awm monitor', () => {
  test('/awm:monitor opens the pane and records it as placed', async ($, on) => {
    const { w, clock } = world(on)
    await start($)
    await clock.settle()
    const out = await $.command.run(MONITOR)
    expect(out.text).toContain('AWM monitor')
    expect(w.opened).toContain('awm-monitor')
    expect(await get<boolean>($, 'monitorOpen')).toBe(true)
    const session = await get<MonitorSession>($, 'monitorSession')
    expect(session.model).toBe('claude-opus-5-5')
  })

  test('agent.spawn tracks agents; the agent.list tick reconciles the counts', async ($, on) => {
    const { w, clock } = world(on)
    let n = 0
    on('agent.spawn', (_$, e) => (e.description === 'refused' ? { deny: 'no' } : { model: 'sonnet', agentId: `ag-${++n}` }))
    await start($)
    await $.command.run(MONITOR)
    await $.agent.spawn(spawnInput('first'))
    await $.agent.spawn(spawnInput('second'))
    await $.agent.spawn(spawnInput('refused')).catch(() => undefined)
    let agents = await get<Record<string, MonitorAgent>>($, 'monitorAgents')
    expect(Object.keys(agents).sort()).toEqual(['ag-1', 'ag-2'])
    expect(agents['ag-1']).toMatchObject({ status: 'running', type: 'awm:implementer', description: 'first', model: 'sonnet' })

    w.agents = [
      { id: 'ag-1', description: 'first', type: 'awm:implementer', status: 'completed' },
      { id: 'ag-2', description: 'second', type: 'awm:implementer', status: 'running' },
      { id: 'ag-3', description: 'scout', type: 'Explore', status: 'idle' },
    ]
    await clock.advance(2_000)
    agents = await get<Record<string, MonitorAgent>>($, 'monitorAgents')
    const by = (s: string) => Object.values(agents).filter((a) => a.status === s).length
    expect([by('running'), by('idle'), by('completed')]).toEqual([1, 1, 1])
    expect(agents['ag-1']?.endedAt).toBe(clock.now())
  })

  test('tool.call keeps a ring of the last 12 main-loop calls', async ($, on) => {
    world(on)
    on('tool.call', () => ({ result: 'ok', text: 'ok' }) as never)
    await start($)
    for (let i = 0; i < 14; i++) await $.tool.call({ tool: 'Read', file_path: `/f${i}` } as never)
    const s = await get<MonitorSession>($, 'monitorSession')
    expect(s.tools).toHaveLength(12)
    expect(s.tools.every((t) => t.tool === 'Read' && t.doneAt !== undefined && t.isError === false)).toBe(true)
  })

  test('turn.complete adds usage to the totals and reads context and cost', async ($, on) => {
    world(on)
    on('turn.start', (_$, e) => ({ turnId: e.turnId }))
    on('turn.complete', () => ({ text: '' }))
    await start($)
    const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, model: 'm' }
    await $.turn.start({ text: 'hi', turnId: 't1' })
    expect((await get<MonitorSession>($, 'monitorSession')).turnId).toBe('t1')
    const done = { answer: 'a', durationMs: 5, isAborted: false, reason: 'answer', usage } as const
    await $.turn.complete({ ...done, turnId: 't1' })
    await $.turn.complete({ ...done, turnId: 't2' })
    // a subagent's turn does not count for the main session
    await $.turn.complete({ ...done, turnId: 't3', agentId: 'ag-9' })
    const s = await get<MonitorSession>($, 'monitorSession')
    expect(s.turnsDone).toBe(2)
    expect(s.turnId).toBeUndefined()
    expect(s.totals).toEqual({ input: 200, output: 40, cacheRead: 10, cacheWrite: 2 })
    expect(s.costUsd).toBe(1.84)
    expect(s.contextPercent).toBe(38)
    expect(s.contextWindow).toBe(200_000)
  })

  test('a failed board fetch keeps the last snapshot with ok: false', async ($, on) => {
    const { w, clock } = world(on)
    await start($)
    await clock.settle()
    let board = await get<BoardSnapshot | null>($, 'monitorBoard')
    expect(board).toMatchObject({ ok: true, inboxUnread: 3, task: { taskKey: 'AWM-57', title: 'Acceptance criteria checklist' } })

    w.fetch = () => new Error('connect ECONNREFUSED')
    await $.command.run(MONITOR)
    await clock.advance(10_000)
    board = await get<BoardSnapshot | null>($, 'monitorBoard')
    expect(board?.ok).toBe(false)
    expect(board?.error).toContain('ECONNREFUSED')
    expect(board?.task?.title).toBe('Acceptance criteria checklist')
    expect(board?.inboxUnread).toBe(3)
  })
})
