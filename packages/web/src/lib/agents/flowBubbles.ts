/**
 * Tool-call bubbles of the agent flow map: what is running or just ended per agent, and how a bubble looks at a moment.
 * Pure. A bubble appears when its call starts (PreToolUse), keeps running until the call leaves the running list, shows
 * the result (PostToolUse) and fades. A call that leaves the list with no finished record has an unknown result: the
 * session stopped or the agent went stale, so it fades with neither a tick nor a cross.
 */

export type FlowBubbleEnd = 'ok' | 'error' | 'unknown';

export interface FlowBubble {
  id: string;
  tool: string;
  summary: string;
  /** Epoch ms the call started, by the agent's clock: the elapsed time. */
  startedAt: number;
  /** Epoch ms this browser first saw it: the entrance, so a clock difference cannot skip or repeat it. */
  seenAt: number;
  end: FlowBubbleEnd | null;
  /** Epoch ms this browser saw the end. */
  endedAt: number | null;
}

/** What the bubbles are made from: `ToolCallsResult` of one agent. */
export interface FlowBubbleSource {
  running: readonly { toolUseId: string; tool: string; summary: string; at: string }[];
  calls: readonly {
    id: string;
    toolUseId: string | null;
    tool: string;
    summary: string;
    status: 'ok' | 'error';
    at: string;
    ms: number | null;
  }[];
}

export interface FlowBubbleTracker {
  byAgent: Map<string, FlowBubble[]>;
  /** Ids of the finished calls seen per agent: older ones never turn into bubbles. */
  seen: Map<string, Set<string>>;
}

export const newBubbleTracker = (): FlowBubbleTracker => ({ byAgent: new Map(), seen: new Map() });

const ENTER_MS = 160;
const DOT_STEP_MS = 350;
/** From here a running bubble also shows the elapsed time. */
const LONG_RUN_MS = 10_000;
const HOLD_MS: Record<FlowBubbleEnd, number> = { ok: 700, error: 4000, unknown: 0 };
const FADE_MS = 500;
const ENTER_RISE = 4;
const FADE_RISE = 6;

/** True once a bubble has played out. */
export function flowBubbleGone(b: FlowBubble, now: number): boolean {
  return b.end !== null && b.endedAt !== null && now - b.endedAt >= HOLD_MS[b.end] + FADE_MS;
}

/** The next tracker for the agents in `sources`; the same input again changes nothing. An absent agent loses its bubbles. */
export function stepBubbles(
  prev: FlowBubbleTracker,
  sources: ReadonlyMap<string, FlowBubbleSource>,
  now: number,
): FlowBubbleTracker {
  const next = newBubbleTracker();
  for (const [agentId, source] of sources) {
    const before = prev.byAgent.get(agentId) ?? [];
    const seenBefore = prev.seen.get(agentId);
    const seen = new Set(source.calls.map((c) => c.id));
    next.seen.set(agentId, seen);
    const finished = new Map(source.calls.flatMap((c) => (c.toolUseId === null ? [] : [[c.toolUseId, c] as const])));
    const runningIds = new Set(source.running.map((r) => r.toolUseId));
    const bubbles: FlowBubble[] = [];
    for (const b of before) {
      if (b.end !== null) {
        if (!flowBubbleGone(b, now)) bubbles.push(b);
      } else if (runningIds.has(b.id)) {
        bubbles.push(b);
      } else {
        bubbles.push({ ...b, end: finished.get(b.id)?.status ?? 'unknown', endedAt: now });
      }
    }
    const known = new Set(bubbles.map((b) => b.id));
    for (const r of source.running) {
      if (known.has(r.toolUseId)) continue;
      bubbles.push({
        id: r.toolUseId,
        tool: r.tool,
        summary: r.summary,
        startedAt: Date.parse(r.at),
        seenAt: now,
        end: null,
        endedAt: null,
      });
    }
    // A call that started and ended between two fetches still gets its moment. Not on first sight of the agent: those
    // calls are history.
    if (seenBefore) {
      for (const c of [...source.calls].reverse()) {
        if (c.toolUseId === null || seenBefore.has(c.id) || known.has(c.toolUseId)) continue;
        if (before.some((b) => b.id === c.toolUseId)) continue;
        bubbles.push({
          id: c.toolUseId,
          tool: c.tool,
          summary: c.summary,
          startedAt: Date.parse(c.at) - (c.ms ?? 0),
          seenAt: now,
          end: c.status,
          endedAt: now,
        });
      }
    }
    if (bubbles.length > 0) next.byAgent.set(agentId, bubbles);
  }
  return next;
}

export interface FlowBubbleLook {
  phase: 'running' | FlowBubbleEnd;
  /** 0..1 */
  alpha: number;
  /** Upward offset in px at 100%. */
  rise: number;
  /** `.` `..` `...`, or a still `…` with reduced motion; empty once ended. */
  dots: string;
  /** `12s`, `3m`, `1h` from LONG_RUN_MS on while running; else null. */
  elapsed: string | null;
}

function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h`;
}

/** How a bubble looks at `now`. Reduced motion keeps the timing but has no rise, no fade and no moving dots. */
export function flowBubbleLook(b: FlowBubble, now: number, reduced: boolean): FlowBubbleLook {
  if (b.end === null || b.endedAt === null) {
    const age = Math.max(0, now - b.seenAt);
    const entering = !reduced && age < ENTER_MS;
    const eased = entering ? 1 - (1 - age / ENTER_MS) ** 3 : 1;
    const running = Math.max(0, now - b.startedAt);
    return {
      phase: 'running',
      alpha: eased,
      rise: entering ? -(1 - eased) * ENTER_RISE : 0,
      dots: reduced ? '…' : (['.', '..', '...'][Math.floor(age / DOT_STEP_MS) % 3] as string),
      elapsed: running >= LONG_RUN_MS ? formatElapsed(running) : null,
    };
  }
  const fading = Math.min(1, Math.max(0, now - b.endedAt - HOLD_MS[b.end]) / FADE_MS);
  return {
    phase: b.end,
    alpha: reduced ? (fading < 1 ? 1 : 0) : 1 - fading,
    rise: reduced ? 0 : fading * FADE_RISE,
    dots: '',
    elapsed: null,
  };
}

/**
 * Which bubbles fit one row of `maxWidth`, in order, leaving room for the `+N` chip when some running call does not fit.
 * `overflow` counts only running calls: an ended bubble that does not fit is simply not worth a number.
 */
export function layoutBubbles(
  bubbles: readonly FlowBubble[],
  widthOf: (b: FlowBubble) => number,
  maxWidth: number,
  gap: number,
  overflowWidth: number,
): { shown: { bubble: FlowBubble; x: number; width: number }[]; overflow: number; overflowX: number } {
  const shown: { bubble: FlowBubble; x: number; width: number }[] = [];
  let x = 0;
  let overflow = 0;
  // The first bubble always shows, so it is cut to the row (and to the room the `+N` chip may need).
  const firstMax = bubbles.length > 1 ? maxWidth - gap - overflowWidth : maxWidth;
  for (const bubble of bubbles) {
    const width = shown.length === 0 ? Math.min(widthOf(bubble), firstMax) : widthOf(bubble);
    if (x + width + gap + overflowWidth > maxWidth && shown.length > 0) {
      if (bubble.end === null) overflow += 1;
      continue;
    }
    if (overflow > 0) {
      if (bubble.end === null) overflow += 1;
      continue;
    }
    shown.push({ bubble, x, width });
    x += width + gap;
  }
  return { shown, overflow, overflowX: x };
}

/** Number of calls still running. */
export const runningBubbles = (bubbles: readonly FlowBubble[]): number => bubbles.filter((b) => b.end === null).length;
