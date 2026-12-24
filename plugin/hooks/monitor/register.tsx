import type { EngineInterface, Register, RenderInput } from 'claude-code';
import { atom, read, update } from 'claude-code';

import type { BoardSnapshot, MonitorAgent } from '../../types';
import {
  awmHomeFrom,
  boardBase,
  boardRequests,
  parseSessionState,
  reduceSnapshot,
  sessionStatePath,
  tokenFrom,
} from './lib/board';
import type { AgentMap } from './lib/model';
import {
  agentDenied,
  agentPending,
  agentStarted,
  emptySession,
  reconcileAgents,
  toolDone,
  toolStarted,
  turnCompleted,
  turnStarted,
  withModel,
  withUsage,
} from './lib/model';
import type { Tone } from './lib/view';
import { buildView } from './lib/view';
import type { WakeIo } from './lib/wake';
import { checkWakes, MUTED, newWakeState, releaseHeld, shouldMute } from './lib/wake';

// AWM monitor pane (docs/superpowers/specs/2026-10-13-awm-monitor-pane-design.md).
//
// Data side: the hooks below keep four `$.state` values of plugin `awm` up to date
// (contract: plugin/types/index.d.ts). The drawing reads them with `read($, <atom>)`
// in `renderPane`, so every write redraws the pane. Every hook calls `next(e)` and
// never breaks the chain: each `$` call of ours goes through `safe`, which logs a
// failure to the debug log and carries on. Behind the repo switch `hooks.wake` it
// also sends the wake of a lost wait and mutes a parked agent's "still waiting" notice (lib/wake.ts).

export const PANE_ID = 'awm-monitor';
export const PANE_TITLE = 'AWM monitor';

/** Base tick of the one interval timer; the slower cadences are multiples of it. */
export const TICK_MS = 2_000;
/** Reconcile with `$.agent.list()` every tick while the pane is placed, every 5th (10 s) while not. */
const RECONCILE_EVERY_HIDDEN = 5;
/** Board poll: every 5th tick (10 s) while placed, every 15th (30 s) while hidden. */
const BOARD_EVERY_PLACED = 5;
const BOARD_EVERY_HIDDEN = 15;
/** Look for lost waits (`hooks.wake`, lib/wake.ts): every 30th tick (60 s). */
const WAKE_EVERY = 30;

// ------------------------------------------------------------------ state atoms

export const agentsAtom = atom({ plugin: 'awm', key: 'monitorAgents' } as const, {} as Record<string, MonitorAgent>);
export const sessionAtom = atom({ plugin: 'awm', key: 'monitorSession' } as const, emptySession());
export const boardAtom = atom({ plugin: 'awm', key: 'monitorBoard' } as const, null as BoardSnapshot | null);
export const openAtom = atom({ plugin: 'awm', key: 'monitorOpen' } as const, false);
/** Redraw trigger: the tick bumps it so clock-driven rows (turn timer, stale countdown) move between events. */
export const tickAtom = atom({ plugin: 'awm', key: 'monitorTick' } as const, 0);

// ------------------------------------------------- module values (lost on reload)

let timer: { cancel: () => void } | undefined;
let tickCount = 0;
let tickRunning = false;
let boardInFlight = false;
const wakeState = newWakeState();
/** Whether this load already tried the unasked open (fullscreen sidebar). */
let autoOpenDone = false;
/** Set at session.start: open the pane unasked once the terminal says it is fullscreen. */
let autoOpenWanted = false;

type $ = EngineInterface;

const errText = (err: unknown): string =>
  err instanceof Error ? err.message : typeof err === 'string' ? err : String(err);

function logDebug($: $, what: string, err: unknown): void {
  try {
    $.ui.log(`awm monitor: ${what}: ${errText(err)}`, { to: 'debug' });
  } catch {
    // logging must never throw into the engine
  }
}

/** Runs `fn`, logs a failure to the debug log and answers `undefined` instead of throwing. */
async function safe<T>($: $, what: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    logDebug($, what, err);
    return undefined;
  }
}

const now = ($: $): Promise<number> => $.clock.now();

// ------------------------------------------------------------------ pane open

/** Writes `monitorOpen` only when it changes (each write redraws the readers). */
async function setOpen($: $, isPlaced: boolean): Promise<void> {
  const cur = await read($, openAtom);
  if (cur !== isPlaced) await update($, openAtom, () => isPlaced);
}

/** Opens (or retitles) the pane and records whether a surface draws it now. */
export async function openPane($: $): Promise<boolean> {
  const opened = await $.ui.open({ id: PANE_ID, title: PANE_TITLE });
  await setOpen($, opened.isPlaced);
  return opened.isPlaced;
}

/** `monitorOpen` from the engine's record of our panes; falls back to the stored value. */
async function refreshOpen($: $): Promise<boolean> {
  const panes = await safe($, 'ui.panes', () => $.ui.panes());
  if (!panes) return (await safe($, 'read monitorOpen', () => read($, openAtom))) ?? false;
  const isPlaced = panes.some((p) => p.id === PANE_ID && p.isPlaced);
  await safe($, 'write monitorOpen', () => setOpen($, isPlaced));
  return isPlaced;
}

// ---------------------------------------------------------------- agents tick

/** One reconcile of the agent map with `$.agent.list()`. */
export async function reconcileTick($: $): Promise<void> {
  const list = await $.agent.list();
  const t = await now($);
  await update($, agentsAtom, (m) => reconcileAgents(m, list, t));
}

// ----------------------------------------------------------------- board poll

/** Env names `$.env.get` reads must be literals (validate lists them). */
async function readEnv($: $) {
  const [AWM_HOME, HOME, AWM_URL, AWM_TOKEN] = await Promise.all([
    $.env.get('AWM_HOME'),
    $.env.get('HOME'),
    $.env.get('AWM_URL'),
    $.env.get('AWM_TOKEN'),
  ]);
  return { AWM_HOME, HOME, AWM_URL, AWM_TOKEN };
}

const readText = async ($: $, path: string): Promise<string | undefined> => {
  try {
    return await $.fs.read(path);
  } catch {
    return undefined; // a missing file is not an error here
  }
};

async function fetchJson($: $, req: { url: string; headers: Record<string, string> }): Promise<unknown> {
  const res = await $.http.fetch(req.url, { method: 'GET', headers: req.headers });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${req.url}`);
  return JSON.parse(res.text);
}

/**
 * One board poll: session state file -> task + inbox from the board -> `monitorBoard`.
 * A failed task fetch keeps the last snapshot with `ok: false, error`; a failed inbox
 * fetch only drops the unread count. Skips while a poll is in flight.
 */
export async function pollBoard($: $): Promise<void> {
  if (boardInFlight) return;
  boardInFlight = true;
  try {
    const env = await readEnv($);
    const home = awmHomeFrom(env);
    const sessionId = await $.session.id();
    const ids = parseSessionState(await readText($, sessionStatePath(home, sessionId)));
    const token = tokenFrom(env, env.AWM_TOKEN ? undefined : await readText($, `${home}/token`));
    const reqs = boardRequests(boardBase(env), token, ids);

    let input: { taskJson?: unknown; inboxJson?: unknown; error?: string } = {};
    if (reqs.task) {
      try {
        input.taskJson = await fetchJson($, reqs.task);
      } catch (err) {
        input = { error: errText(err) };
      }
      if (input.error === undefined && reqs.inbox) {
        const inbox = reqs.inbox;
        input.inboxJson = await safe($, 'inbox fetch', () => fetchJson($, inbox));
      }
    }
    const t = await now($);
    await update($, boardAtom, (prev) => reduceSnapshot(prev, input, t));
  } catch (err) {
    logDebug($, 'board poll', err);
  } finally {
    boardInFlight = false;
  }
}

// ----------------------------------------------------------------- lost waits

/** Board answer the parent's notice waits for at most; past it the notice is shown. */
const MUTE_TIMEOUT_MS = 5_000;

function wakeIo($: $, timeoutMs?: number): WakeIo {
  return {
    now: () => now($),
    root: () => $.session.root(),
    sessionId: () => $.session.id(),
    env: () => readEnv($),
    read: (path) => readText($, path),
    list: async (path) => ((await $.fs.exists(path)) ? (await $.fs.list(path)).map((f) => f.name) : []),
    agents: () => $.agent.list(),
    // no redirects: the request carries the agent's secret
    fetch: (url, init) => $.http.fetch(url, { ...init, redirect: 'manual', ...(timeoutMs ? { timeoutMs } : {}) }),
    send: (agentId, text) => $.session.send({ to: { agentId }, text }),
    log: (text) => logDebug($, 'wake', text),
  };
}

/** One look for lost waits of this session's parked subagents; only reads the settings file while `hooks.wake` is off. */
const wakeTick = ($: $): Promise<void> => checkWakes(wakeState, wakeIo($));

// ---------------------------------------------------------------------- timer

/** Bumps `monitorTick` when a shown row depends on the clock: a running turn or a stale countdown. */
async function redrawTick($: $): Promise<void> {
  const [session, board] = await Promise.all([read($, sessionAtom), read($, boardAtom)]);
  if (session.turnId !== undefined || board?.task?.assignedAgent?.staleAt) await update($, tickAtom, (n) => n + 1);
}

async function tick($: $): Promise<void> {
  if (tickRunning) return;
  tickRunning = true;
  try {
    tickCount++;
    const placed = await refreshOpen($);
    if (placed || tickCount % RECONCILE_EVERY_HIDDEN === 0) await safe($, 'agent reconcile', () => reconcileTick($));
    if (placed) await safe($, 'redraw tick', () => redrawTick($));
    if (tickCount % (placed ? BOARD_EVERY_PLACED : BOARD_EVERY_HIDDEN) === 0) void pollBoard($);
    if (tickCount % WAKE_EVERY === 0) void wakeTick($);
  } catch (err) {
    logDebug($, 'tick', err);
  } finally {
    tickRunning = false;
  }
}

function startTimer($: $): void {
  timer?.cancel();
  tickCount = 0;
  timer = $.clock.every(TICK_MS, () => {
    void tick($);
  });
}

// ---------------------------------------------------------------- the drawing

/** Theme keys per row tone; `dim` is `dimColor`, `normal` the surface's text colour. */
const TONE_COLOR: Record<Tone, string | undefined> = {
  normal: undefined,
  dim: undefined,
  accent: 'claude',
  error: 'error',
  warning: 'warning',
};

/** A positive finite number, else undefined. */
const room = (n: number | undefined): number | undefined =>
  n !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;

/**
 * Draws the pane body: Task / Session / Subagents rows from `lib/view.ts`, each clipped
 * to `e.props.bodyColumns`, cut to the rows the body (and the screen) has. Plain column
 * `Box` + one `Text` per row so the tree validates on every surface. Reads the atoms
 * and the clock only; never writes state.
 */
async function renderPane($: $, e: RenderInput<'Pane'>) {
  const { Box, Text } = $.ui.resolve(e);
  const [agents, session, board, t] = await Promise.all([
    read($, agentsAtom),
    read($, sessionAtom),
    read($, boardAtom),
    now($),
    read($, tickAtom), // subscribes the drawing to the clock tick
  ]);
  const columns = room(e.props.bodyColumns) ?? room(e.viewport?.columns) ?? 80;
  const limits = [room(e.viewport?.rows), room(e.props.scroll?.bodyRows)].filter((n): n is number => n !== undefined);
  const rows = buildView({
    agents,
    session,
    board,
    now: t,
    columns,
    rows: limits.length ? Math.min(...limits) : undefined,
  });
  return (
    <Box flexDirection="column">
      {rows.map((r) => {
        const color = TONE_COLOR[r.tone];
        return (
          <Text
            wrap="truncate-end"
            {...(color ? { color } : {})}
            {...(r.tone === 'dim' ? { dimColor: true } : {})}
            {...(r.bold ? { bold: true } : {})}
          >
            {r.text}
          </Text>
        );
      })}
    </Box>
  );
}

// ----------------------------------------------------------------------- hooks

/** The key of a pending spawn: a workflow run shares one tool_use_id over its agents. */
const spawnKey = (e: { tool_use_id: string; workflow?: { agentIndex: number } }): string =>
  e.workflow ? `${e.tool_use_id}#${e.workflow.agentIndex}` : e.tool_use_id;

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await safe($, 'session.model', async () => {
      const model = await $.session.model();
      await update($, sessionAtom, (s) => withModel(s, model));
    });
    // The pane opens unasked only as a fullscreen sidebar; at session.start no surface
    // has said whether it is fullscreen, so the PromptHint render below decides. A
    // reload that finds the pane already open leaves it alone.
    autoOpenDone = false;
    autoOpenWanted = e.isInteractive;
    const panes = await safe($, 'ui.panes', () => $.ui.panes());
    if (panes?.some((p) => p.id === PANE_ID)) autoOpenWanted = false;
    await refreshOpen($);
    startTimer($);
    void pollBoard($);
    return next(e);
  });

  on('command.run', { command: 'awm:monitor' }, async ($) => {
    const isPlaced = (await safe($, 'ui.open', () => openPane($))) ?? false;
    autoOpenWanted = false;
    void pollBoard($);
    void safe($, 'agent reconcile', () => reconcileTick($));
    return {
      text: isPlaced
        ? 'AWM monitor pane opened.'
        : 'AWM monitor pane opened; it shows once the terminal is wide enough.',
    };
  });

  on('ui.close', { id: PANE_ID }, async ($, e, next) => {
    await safe($, 'write monitorOpen', () => setOpen($, false));
    autoOpenWanted = false;
    return next(e);
  }).catch((_$, e, next) => next(e));

  // Sniffs `viewport.isFullscreen` once (the terminal draws the prompt hint from the
  // start) and opens the pane unasked only where it would be a sidebar. Draws nothing.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    if (autoOpenWanted && !autoOpenDone && e.viewport?.isFullscreen !== undefined) {
      autoOpenDone = true;
      if (e.viewport.isFullscreen) void safe($, 'auto open', () => openPane($));
    }
    return next(e);
  });

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, ($, e) => renderPane($, e));

  on('agent.spawn', async ($, e, next) => {
    const key = spawnKey(e);
    await safe($, 'agent pending', async () => {
      const t = await now($);
      const info: { type: string; description: string; model?: string; parentId?: string } = {
        type: e.subagentType,
        description: e.description,
      };
      if (e.model !== undefined) info.model = e.model;
      if (e.parentAgentId !== undefined) info.parentId = e.parentAgentId;
      await update($, agentsAtom, (m) => agentPending(m, key, info, t));
    });
    let result;
    try {
      result = await next(e);
    } catch (err) {
      await safe($, 'agent drop', () => update($, agentsAtom, (m) => agentDenied(m, key)));
      throw err;
    }
    const r = result;
    await safe($, 'agent started', async () => {
      if (r.deny !== undefined || !r.agentId) {
        // refused, or a remote workflow agent no list will ever name
        await update($, agentsAtom, (m) => agentDenied(m, key));
        return;
      }
      const agentId = r.agentId;
      const t = await now($);
      await update($, agentsAtom, (m): AgentMap => {
        const started = agentStarted(m, key, agentId, t);
        const row = started[agentId];
        return row && r.model ? { ...started, [agentId]: { ...row, model: r.model } } : started;
      });
    });
    return result;
  }).catch((_$, e, next) => next(e));

  // `next` first: a report the review put a warning on, or a hook beneath changed or took, is never muted.
  on('agent.report', async ($, e, next) => {
    const result = await next(e);
    if (result.consumed !== undefined || result.warning !== undefined || result.text !== e.text) return result;
    return (await shouldMute(wakeIo($, MUTE_TIMEOUT_MS), e)) ? { consumed: MUTED } : result;
  }).catch((_$, e, next) => next(e));

  // The tool ring is the main session's: a subagent's tool calls (e.agentId) are left out.
  on('tool.call', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e);
    const id = e.tool_use_id;
    const tool = String(e.tool);
    if (id) {
      await safe($, 'tool start', async () => {
        const t = await now($);
        await update($, sessionAtom, (s) => toolStarted(s, id, tool, t));
      });
    }
    const result = await next(e);
    if (id) {
      await safe($, 'tool done', async () => {
        const t = await now($);
        const isError = result.deny !== undefined || result.isError === true;
        await update($, sessionAtom, (s) => toolDone(s, id, isError, t));
      });
    }
    return result;
  }).catch((_$, e, next) => next(e));

  // Main-loop turns only; a subagent's run raises turn.complete with its agentId.
  on('turn.start', async ($, e, next) => {
    await safe($, 'turn start', async () => {
      const t = await now($);
      await update($, sessionAtom, (s) => turnStarted(s, e.turnId, t));
    });
    return next(e);
  });

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e);
    await safe($, 'turn complete', async () => {
      const t = await now($);
      const u = e.usage;
      const usage = u && {
        input: u.input_tokens,
        output: u.output_tokens,
        cacheRead: u.cache_read_input_tokens,
        cacheWrite: u.cache_creation_input_tokens,
      };
      await update($, sessionAtom, (s) => turnCompleted(s, { usage, reason: e.reason }, t));
    });
    await safe($, 'session usage', async () => {
      const su = await $.session.usage();
      const model = await safe($, 'session.model', () => $.session.model());
      const figures: { costUsd?: number; contextPercent?: number; contextTokens?: number; contextWindow?: number } = {
        contextWindow: su.context.window,
      };
      if (su.cost) figures.costUsd = su.cost.usd;
      if (su.context.percent !== undefined) figures.contextPercent = su.context.percent;
      if (su.context.tokens !== undefined) figures.contextTokens = su.context.tokens;
      await update($, sessionAtom, (s) => withModel(withUsage(s, figures), model));
    });
    // an interrupted turn leaves the session stopped: a send would be refused again
    if (e.reason !== 'aborted' && releaseHeld(wakeState)) void wakeTick($);
    return next(e);
  });
};
