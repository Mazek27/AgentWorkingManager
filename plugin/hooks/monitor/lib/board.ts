// Pure board helpers of the AWM monitor pane: request building and TaskDetail -> BoardSnapshot reduction.
// No runtime imports and no fs / fetch / process: the hooks module passes env values and file text in.
import type { BoardSnapshot, BoardSubtask, BoardTask } from '../../../types';

export type Env = { AWM_HOME?: string; HOME?: string; AWM_URL?: string; AWM_TOKEN?: string };
export type BoardRequest = { url: string; headers: Record<string, string> };
export type SessionState = { agentId?: string; taskId?: string; projectId?: string };

const MAX_SUBTASKS = 20;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** `$AWM_HOME`, else `$HOME/.awm`, else `.awm`. */
export function awmHomeFrom(env: Pick<Env, 'AWM_HOME' | 'HOME'>): string {
  const home = env.AWM_HOME?.trim();
  if (home) return home;
  const h = env.HOME?.trim().replace(/\/+$/, '');
  return h ? `${h}/.awm` : '.awm';
}

export function sessionStatePath(home: string, sessionId: string): string {
  return `${home.replace(/\/+$/, '')}/sessions/${sessionId}.json`;
}

/** The ids of the session state file; missing or corrupt text -> {}. */
export function parseSessionState(text: string | undefined): SessionState {
  if (!text) return {};
  try {
    const o = rec(JSON.parse(text));
    if (!o) return {};
    const out: SessionState = {};
    const agentId = str(o.agentId);
    const taskId = str(o.taskId);
    const projectId = str(o.projectId);
    if (agentId) out.agentId = agentId;
    if (taskId) out.taskId = taskId;
    if (projectId) out.projectId = projectId;
    return out;
  } catch {
    return {};
  }
}

/** Board origin without trailing slash or /mcp: AWM_URL, else http://127.0.0.1:4000. */
export function boardBase(env: Pick<Env, 'AWM_URL'>): string {
  const raw = env.AWM_URL?.trim() || 'http://127.0.0.1:4000';
  return raw.replace(/\/+$/, '').replace(/\/mcp$/, '');
}

/** AWM_TOKEN (trimmed), else the trimmed token file text, else ''. */
export function tokenFrom(env: Pick<Env, 'AWM_TOKEN'>, tokenFileText: string | undefined): string {
  return env.AWM_TOKEN?.trim() || tokenFileText?.trim() || '';
}

/** GET requests for the task and the agent inbox; a request is left out when its id is missing. */
export function boardRequests(
  base: string,
  token: string,
  ids: { taskId?: string; agentId?: string },
): { task?: BoardRequest; inbox?: BoardRequest } {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const out: { task?: BoardRequest; inbox?: BoardRequest } = {};
  if (ids.taskId) out.task = { url: `${base}/api/tasks/${encodeURIComponent(ids.taskId)}`, headers: { ...headers } };
  if (ids.agentId)
    out.inbox = { url: `${base}/api/agents/${encodeURIComponent(ids.agentId)}/inbox`, headers: { ...headers } };
  return out;
}

function mapTask(json: unknown): { task: BoardTask; control?: 'paused' | 'stopping' } | undefined {
  const t = rec(json);
  const id = t && str(t.id);
  if (!t || !id) return undefined;
  const subs: BoardSubtask[] = (Array.isArray(t.subtasks) ? t.subtasks : [])
    .map((s) => rec(s))
    .filter((s): s is Record<string, unknown> => !!s)
    .map((s) => ({ title: str(s.title) ?? '', status: str(s.status) ?? 'todo' }));
  const subtasks = [...subs.filter((s) => s.status !== 'done'), ...subs.filter((s) => s.status === 'done')].slice(
    0,
    MAX_SUBTASKS,
  );
  const counts: Record<string, number> = {};
  for (const [k, v] of Object.entries(rec(t.subtaskCounts) ?? {})) if (typeof v === 'number') counts[k] = v;
  const a = rec(t.assignedAgent);
  const assignedAgent: BoardTask['assignedAgent'] = { name: (a && str(a.name)) ?? '' };
  const staleAt = a && str(a.staleAt);
  if (staleAt) assignedAgent.staleAt = staleAt;
  const oq = t.openQuestions;
  const task: BoardTask = {
    id,
    taskKey: str(t.key) ?? id,
    title: str(t.title) ?? '',
    status: str(t.status) ?? '',
    priority: str(t.priority) ?? '',
    subtaskCounts: counts,
    subtasks,
    openQuestions: typeof oq === 'number' ? oq : Array.isArray(oq) ? oq.length : 0,
    assignedAgent,
  };
  const control = a && str(a.stopRequestedAt) ? 'stopping' : a && str(a.pausedAt) ? 'paused' : undefined;
  return { task, control };
}

/**
 * Folds one poll into a snapshot. Error: keep the previous task / inbox, ok false. Success: map the TaskDetail
 * (no taskJson = no current task) and the inbox `unread` count. Tolerates any unknown JSON.
 */
export function reduceSnapshot(
  prev: BoardSnapshot | null,
  input: { taskJson?: unknown; inboxJson?: unknown; error?: string },
  now: number,
): BoardSnapshot {
  if (input.error !== undefined) {
    return { ...(prev ?? {}), fetchedAt: now, ok: false, error: input.error };
  }
  const snap: BoardSnapshot = { fetchedAt: now, ok: true };
  const mapped = input.taskJson === undefined ? undefined : mapTask(input.taskJson);
  if (mapped) {
    snap.task = mapped.task;
    if (mapped.control) snap.control = mapped.control;
    const unread = rec(input.inboxJson)?.unread;
    if (typeof unread === 'number') snap.inboxUnread = unread;
  }
  return snap;
}
