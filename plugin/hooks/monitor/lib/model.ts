// Pure state reducers for the AWM monitor pane. Every function returns new
// objects and never mutates its input. No runtime imports.
import type { MonitorAgent, MonitorAgentStatus, MonitorSession, MonitorTokenUsage, ToolRow } from '../../../types';

export const TOOL_RING = 12;
export const FINISHED_CAP = 20;

export type AgentMap = Record<string, MonitorAgent>;

/** Minimal structural shape of claude-code's AgentInfo. */
export type AgentInfoLike = {
  id: string;
  type?: string;
  description?: string;
  status: string;
  model?: string;
  parentId?: string;
};

const FINISHED = new Set<string>(['completed', 'failed', 'killed']);
const KNOWN = new Set<string>(['pending', 'running', 'waiting', 'idle', 'completed', 'failed', 'killed']);

const isFinished = (s: string): boolean => FINISHED.has(s);
const toStatus = (s: string): MonitorAgentStatus => (KNOWN.has(s) ? s : 'running') as MonitorAgentStatus;

// ---------------------------------------------------------------- agents

export function agentPending(
  map: AgentMap,
  toolUseId: string,
  info: { type: string; description: string; model?: string; parentId?: string },
  now: number,
): AgentMap {
  const row: MonitorAgent = {
    id: toolUseId,
    type: info.type,
    description: info.description,
    status: 'pending',
    startedAt: now,
  };
  if (info.model !== undefined) row.model = info.model;
  if (info.parentId !== undefined) row.parentId = info.parentId;
  return { ...map, [toolUseId]: row };
}

/** Re-key the pending row to the real agent id and mark it running. Unknown toolUseId: no-op. */
export function agentStarted(map: AgentMap, toolUseId: string, agentId: string, now: number): AgentMap {
  const pending = map[toolUseId];
  if (!pending) return map;
  const { [toolUseId]: _drop, ...rest } = map;
  const existing = rest[agentId];
  return {
    ...rest,
    [agentId]: { ...pending, ...existing, id: agentId, status: 'running', startedAt: existing?.startedAt ?? now },
  };
}

/** The spawn was denied: drop the pending row. */
export function agentDenied(map: AgentMap, toolUseId: string): AgentMap {
  if (!(toolUseId in map)) return map;
  const { [toolUseId]: _drop, ...rest } = map;
  return rest;
}

export function reconcileAgents(map: AgentMap, list: AgentInfoLike[], now: number): AgentMap {
  const next: AgentMap = { ...map };
  for (const info of list) {
    const status = toStatus(info.status);
    const cur = next[info.id];
    if (cur) {
      const row: MonitorAgent = { ...cur, status };
      if (info.model !== undefined) row.model = info.model;
      if (isFinished(status)) row.endedAt = cur.endedAt ?? now;
      else delete row.endedAt;
      next[info.id] = row;
    } else {
      const row: MonitorAgent = {
        id: info.id,
        type: info.type ?? 'agent',
        description: info.description ?? '',
        status,
        startedAt: now,
      };
      if (info.model !== undefined) row.model = info.model;
      if (info.parentId !== undefined) row.parentId = info.parentId;
      if (isFinished(status)) row.endedAt = now;
      next[info.id] = row;
    }
  }
  // keep only the newest FINISHED_CAP finished rows
  const finished = Object.values(next)
    .filter((a) => isFinished(a.status))
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  for (const a of finished.slice(FINISHED_CAP)) delete next[a.id];
  return next;
}

/**
 * running = pending + running + waiting (still in flight), idle = idle,
 * done = completed, failed = failed + killed.
 */
export function agentCounts(map: AgentMap): { running: number; idle: number; done: number; failed: number } {
  const c = { running: 0, idle: 0, done: 0, failed: 0 };
  for (const a of Object.values(map)) {
    if (a.status === 'idle') c.idle++;
    else if (a.status === 'completed') c.done++;
    else if (a.status === 'failed' || a.status === 'killed') c.failed++;
    else c.running++;
  }
  return c;
}

const rank = (a: MonitorAgent): number => (isFinished(a.status) ? 2 : a.status === 'idle' ? 1 : 0);

/** Active first (oldest start first), then idle, then finished by endedAt desc. */
export function sortedAgents(map: AgentMap): MonitorAgent[] {
  return Object.values(map).sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    if (rank(a) === 2) return (b.endedAt ?? 0) - (a.endedAt ?? 0);
    return a.startedAt - b.startedAt;
  });
}

// --------------------------------------------------------------- session

const zeroUsage = (): MonitorTokenUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

export function emptySession(): MonitorSession {
  return { turnsDone: 0, totals: zeroUsage(), tools: [] };
}

export function turnStarted(s: MonitorSession, turnId: string, now: number): MonitorSession {
  return { ...s, turnId, turnStartedAt: now };
}

export function turnCompleted(
  s: MonitorSession,
  turn: { usage: Partial<MonitorTokenUsage> | undefined; reason: string },
  now: number,
): MonitorSession {
  const u = turn.usage ?? {};
  const usage: MonitorTokenUsage = {
    input: u.input ?? 0,
    output: u.output ?? 0,
    cacheRead: u.cacheRead ?? 0,
    cacheWrite: u.cacheWrite ?? 0,
  };
  const { turnId: _t, turnStartedAt: _ts, ...rest } = s;
  return {
    ...rest,
    turnsDone: s.turnsDone + 1,
    lastTurn: { usage, endedAt: now, reason: turn.reason },
    totals: {
      input: s.totals.input + usage.input,
      output: s.totals.output + usage.output,
      cacheRead: s.totals.cacheRead + usage.cacheRead,
      cacheWrite: s.totals.cacheWrite + usage.cacheWrite,
    },
  };
}

export function withUsage(
  s: MonitorSession,
  u: { costUsd?: number; contextPercent?: number; contextTokens?: number; contextWindow?: number } | undefined,
): MonitorSession {
  if (!u) return s;
  const next = { ...s };
  if (u.costUsd !== undefined) next.costUsd = u.costUsd;
  if (u.contextPercent !== undefined) next.contextPercent = u.contextPercent;
  if (u.contextTokens !== undefined) next.contextTokens = u.contextTokens;
  if (u.contextWindow !== undefined) next.contextWindow = u.contextWindow;
  return next;
}

export function withModel(s: MonitorSession, model: string | undefined): MonitorSession {
  return model ? { ...s, model } : s;
}

// ----------------------------------------------------------------- tools

export function toolStarted(s: MonitorSession, id: string, tool: string, now: number): MonitorSession {
  const row: ToolRow = { id, tool, startedAt: now };
  const tools = [...s.tools.filter((t) => t.id !== id), row].slice(-TOOL_RING);
  return { ...s, tools };
}

/** Mark a tool row finished. Unknown id: unchanged. */
export function toolDone(s: MonitorSession, id: string, isError: boolean, now: number): MonitorSession {
  if (!s.tools.some((t) => t.id === id)) return s;
  return {
    ...s,
    tools: s.tools.map((t) => (t.id === id ? { ...t, doneAt: now, isError } : t)),
  };
}
