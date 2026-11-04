/**
 * What changed on the agent flow map between two snapshots: a new agent, a finished one, a question asked or answered,
 * a failed tool call, an agent gone stale or back. Comparing snapshots covers changes that arrive through a refetch,
 * with no need to map every live event. Pure; the UI builds a snapshot per tick and plays each change once.
 *
 * Usage: keep a tracker from `EMPTY_FLOW_TRACKER` in a ref and call `stepFlow` with `flowSnapshot(rows, ...)`.
 * - Step on every tick (`now`), also when the data did not change: the gap rule measures the time between steps, so a
 *   step only on new data would swallow a real spawn on a board that was quiet for minutes.
 * - Snapshot every agent (`rows` of the map, removed ones included), not the shown ones: a filter is not a change.
 * - `hidden` is `document.hidden`; `catchUpAt` is the last moment a catch-up refetch was triggered (the document became
 *   visible, the live connection came back). `refetchOnWindowFocus` lands just after the tab returns, on a visible
 *   document, so `hidden` alone would animate everything that happened in the background.
 */

import type { Agent } from '@awm/shared';

/** Steps further apart than this are a catch-up (machine sleep, frozen timers). Above the 15 s of `useTick`. */
export const FLOW_CATCHUP_GAP_MS = 60_000;
/** Quiet time after a first load or a catch-up: the refetch it starts (cached data on a remount) must not animate. */
export const FLOW_SETTLE_MS = 5_000;
/** Played keys a tracker remembers, oldest dropped first. */
export const FLOW_PLAYED_LIMIT = 500;

export interface FlowQuestion {
  id: string;
  createdAt: string;
}

export interface FlowAgentSnapshot {
  id: string;
  parentId: string | null;
  projectId: string;
  removedAt: string | null;
  staleAt: string | null;
  /** The newest open question, null for none, undefined while not known (query not loaded): no change either way. */
  question: FlowQuestion | null | undefined;
  /** Ids of the failed calls in the trace, undefined while not known (no trace query mounted): no change either way. */
  failedCallIds: readonly string[] | undefined;
}

/** By agent id. */
export type FlowSnapshot = ReadonlyMap<string, FlowAgentSnapshot>;

/** What a snapshot needs of a row of the map (`AgentRowData` fits). */
export interface FlowRow {
  agent: Pick<Agent, 'id' | 'parentAgentId' | 'projectId' | 'removedAt' | 'staleAt'>;
  question: FlowQuestion | null;
}

export interface FlowSnapshotOptions {
  /** False until the open questions have loaded: `row.question` is then null for every agent and means nothing. */
  questionsKnown: boolean;
  /** The agent's tool calls, nullish while not loaded or not fetched. */
  callsOf?: (agentId: string) => ReadonlyArray<{ id: string; status: string }> | null | undefined;
}

export function flowSnapshot(rows: readonly FlowRow[], opts: FlowSnapshotOptions): FlowSnapshot {
  const out = new Map<string, FlowAgentSnapshot>();
  for (const { agent, question } of rows) {
    const calls = opts.callsOf?.(agent.id);
    out.set(agent.id, {
      id: agent.id,
      parentId: agent.parentAgentId,
      projectId: agent.projectId,
      removedAt: agent.removedAt,
      staleAt: agent.staleAt,
      question: opts.questionsKnown ? question : undefined,
      failedCallIds: calls?.filter((c) => c.status === 'error').map((c) => c.id),
    });
  }
  return out;
}

export type FlowChangeKind = 'spawn' | 'finish' | 'ask' | 'answer' | 'fail' | 'stale' | 'unstale';

export interface FlowChange {
  /** Stable for one real change: the UI plays a key once. */
  key: string;
  kind: FlowChangeKind;
  /** The agent the change happened on. */
  agentId: string;
  /** Its parent in the snapshot; null for a root (its parent is not listed, like `buildAgentTree`). */
  parentId: string | null;
  /** The tile of the project (`project:<id>` on the map) is not part of `path`: a path stops at the topmost agent. */
  projectId: string;
  /**
   * Agent ids the signal travels, source first; one id = nothing travels.
   * spawn: parent, agent. finish, ask: agent up to its root. answer: root down to the agent. fail, stale, unstale: agent.
   */
  path: string[];
  /**
   * The node that gets the one-off ring, null for none. spawn, answer: the agent. finish: its parent. ask: the root
   * (the agent itself when it is a root). fail, stale, unstale: none (the node shows them itself).
   */
  receiverId: string | null;
}

const parentOf = (snapshot: FlowSnapshot, agent: FlowAgentSnapshot): string | null =>
  agent.parentId !== null && agent.parentId !== agent.id && snapshot.has(agent.parentId) ? agent.parentId : null;

/** The agent and its ancestors, nearest first (the server refuses cycles; one would end the climb). */
function climb(snapshot: FlowSnapshot, agent: FlowAgentSnapshot): string[] {
  const path = [agent.id];
  let at = parentOf(snapshot, agent);
  while (at !== null && !path.includes(at)) {
    path.push(at);
    const node = snapshot.get(at);
    at = node ? parentOf(snapshot, node) : null;
  }
  return path;
}

const time = (iso: string) => Date.parse(iso);

function questionChange(before: FlowAgentSnapshot, after: FlowAgentSnapshot): 'ask' | 'answer' | null {
  const a = before.question;
  const b = after.question;
  if (a === undefined || b === undefined || a?.id === b?.id) return null;
  if (!a) return 'ask';
  if (!b) return 'answer';
  // The newest open question changed: a newer one was asked, or the newest was answered and an older one remains.
  return time(b.createdAt) >= time(a.createdAt) ? 'ask' : 'answer';
}

/**
 * The changes from `prev` to `next`, in the order of `next`; [] for a first load (`prev` null) and for a quiet board.
 * An agent missing from `next` produces nothing. A new agent is a spawn unless it is already removed or stale (those
 * are old agents coming into the list), and only a question can come with it: its failed calls are its baseline. Once
 * an agent is removed, or while it is being restored, only `finish` is reported for it.
 */
export function diffFlow(prev: FlowSnapshot | null, next: FlowSnapshot): FlowChange[] {
  if (!prev) return [];
  const changes: FlowChange[] = [];
  for (const after of next.values()) {
    const parentId = parentOf(next, after);
    const add = (kind: FlowChangeKind, keyPart: string, path: string[], receiverId: string | null) =>
      changes.push({
        key: `${kind}:${after.id}${keyPart && `:${keyPart}`}`,
        kind,
        agentId: after.id,
        parentId,
        projectId: after.projectId,
        path,
        receiverId,
      });
    const up = () => climb(next, after);
    const ask = (q: FlowQuestion) => {
      const path = up();
      add('ask', q.id, path, path[path.length - 1] ?? after.id);
    };

    const before = prev.get(after.id);
    if (!before) {
      if (after.removedAt !== null || after.staleAt !== null) continue;
      add('spawn', '', parentId === null ? [after.id] : [parentId, after.id], after.id);
      if (after.question) ask(after.question);
      continue;
    }
    if (after.removedAt !== null) {
      if (before.removedAt === null) add('finish', after.removedAt, up(), parentId);
      continue;
    }
    if (before.removedAt !== null) continue;

    if (before.staleAt === null && after.staleAt !== null) add('stale', after.staleAt, [after.id], null);
    if (before.staleAt !== null && after.staleAt === null) add('unstale', before.staleAt, [after.id], null);

    const question = questionChange(before, after);
    if (question === 'ask' && after.question) ask(after.question);
    if (question === 'answer' && before.question) add('answer', before.question.id, up().reverse(), after.id);

    if (before.failedCallIds && after.failedCallIds) {
      const known = new Set(before.failedCallIds);
      const fresh = after.failedCallIds.filter((id) => !known.has(id));
      // A batch of calls can bring several failures at once: one flash for the node.
      if (fresh[0] !== undefined) add('fail', fresh[0], [after.id], null);
    }
  }
  return changes;
}

export interface FlowHop {
  /** Id of the link on the map (`FlowLinkLayout.id`, `parent>child`); folded or hidden nodes have no such link. */
  linkId: string;
  from: string;
  to: string;
  /** True when the signal climbs: travel along `reversePath` instead of `path`. */
  reverse: boolean;
}

/** The path of a change as links of the map, in travel order; [] when nothing travels. */
export function flowHops(change: Pick<FlowChange, 'kind' | 'path'>): FlowHop[] {
  const reverse = change.kind === 'finish' || change.kind === 'ask';
  return change.path.slice(1).map((to, i) => {
    const from = change.path[i] as string;
    return { linkId: reverse ? `${to}>${from}` : `${from}>${to}`, from, to, reverse };
  });
}

export interface AnimateContext {
  /** No baseline yet. */
  firstLoad: boolean;
  /** The document is hidden now. */
  hidden: boolean;
  /** Time since the baseline was taken. */
  elapsedMs: number;
  /** Time since the last catch-up began (load, return to the tab, reconnect); null when there was none. */
  sinceCatchUpMs?: number | null;
}

/**
 * Whether a diff may play. When it may not, the caller drops the changes and still takes `next` as the new baseline, so
 * they do not come back later. A negative `elapsedMs` (the clock moved back) counts as a catch-up.
 */
export function shouldAnimate({ firstLoad, hidden, elapsedMs, sinceCatchUpMs = null }: AnimateContext): boolean {
  if (firstLoad || hidden) return false;
  if (!(elapsedMs >= 0 && elapsedMs <= FLOW_CATCHUP_GAP_MS)) return false;
  return sinceCatchUpMs === null || sinceCatchUpMs >= FLOW_SETTLE_MS;
}

export interface FlowTracker {
  /** The baseline. */
  snapshot: FlowSnapshot | null;
  takenAt: number | null;
  /** When this tracker last saw a catch-up begin (first load, hidden document, gap between steps). */
  settleFrom: number | null;
  /** Keys already reported or dropped, oldest first. */
  played: readonly string[];
}

export const EMPTY_FLOW_TRACKER: FlowTracker = { snapshot: null, takenAt: null, settleFrom: null, played: [] };

export interface FlowStepContext {
  now: number;
  hidden: boolean;
  /** Last moment a catch-up refetch was triggered that this tracker cannot see (visibility change, reconnect). */
  catchUpAt?: number | null;
}

/**
 * One step: `next` becomes the baseline, and `changes` holds what to play. A key is reported at most once, also when
 * an agent or a question flickers in and out of a refetch.
 */
export function stepFlow(
  tracker: FlowTracker,
  next: FlowSnapshot,
  { now, hidden, catchUpAt = null }: FlowStepContext,
): { tracker: FlowTracker; changes: FlowChange[] } {
  const firstLoad = tracker.snapshot === null;
  const elapsedMs = tracker.takenAt === null ? 0 : now - tracker.takenAt;
  const gap = !(elapsedMs >= 0 && elapsedMs <= FLOW_CATCHUP_GAP_MS);
  const settleFrom = firstLoad || hidden || gap ? now : tracker.settleFrom;
  const since = Math.max(settleFrom ?? Number.NEGATIVE_INFINITY, catchUpAt ?? Number.NEGATIVE_INFINITY);
  const animate = shouldAnimate({
    firstLoad,
    hidden,
    elapsedMs,
    sinceCatchUpMs: Number.isFinite(since) ? now - since : null,
  });

  const seen = new Set(tracker.played);
  const fresh = diffFlow(tracker.snapshot, next).filter((c) => !seen.has(c.key));
  const played = fresh.length > 0 ? [...tracker.played, ...fresh.map((c) => c.key)] : tracker.played;
  return {
    tracker: { snapshot: next, takenAt: now, settleFrom, played: played.slice(-FLOW_PLAYED_LIMIT) },
    changes: animate ? fresh : [],
  };
}
