import type { TraceNode } from '@awm/shared';

// Pure helpers of the task trace waterfall (CONTRACT "Task trace"): time scale, slowest step, child folding.

/** Minimum bar width in percent of the axis, so a one-second step stays visible. */
export const MIN_BAR_PCT = 0.8;

export interface TraceDomain {
  /** Epoch ms of the left edge. */
  start: number;
  /** Epoch ms of the right edge (`> start`). */
  end: number;
}

/** End of a node in epoch ms: its `end`, or `nowMs` while open (never before its start). */
export function nodeEndMs(node: Pick<TraceNode, 'start' | 'end'>, nowMs: number): number {
  const start = Date.parse(node.start);
  const end = node.end === null ? nowMs : Date.parse(node.end);
  return Math.max(start, end);
}

/** Duration of a node in ms (open nodes run to `nowMs`). */
export const nodeDurationMs = (node: Pick<TraceNode, 'start' | 'end'>, nowMs: number): number =>
  nodeEndMs(node, nowMs) - Date.parse(node.start);

/** Every node of the forest, parents before their children. */
export function flattenNodes(nodes: readonly TraceNode[]): TraceNode[] {
  const out: TraceNode[] = [];
  for (const n of nodes) {
    out.push(n);
    out.push(...flattenNodes(n.children));
  }
  return out;
}

/** The axis: earliest start to the latest end (open nodes to `nowMs`); null without nodes. A zero span gets one second. */
export function traceDomain(nodes: readonly TraceNode[], nowMs: number): TraceDomain | null {
  const all = flattenNodes(nodes);
  if (all.length === 0) return null;
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const n of all) {
    start = Math.min(start, Date.parse(n.start));
    end = Math.max(end, nodeEndMs(n, nowMs));
  }
  return { start, end: end > start ? end : start + 1000 };
}

/** Left offset and width of a node's bar in percent of the axis (the width is at least `MIN_BAR_PCT`, kept inside it). */
export function barRect(
  node: Pick<TraceNode, 'start' | 'end'>,
  domain: TraceDomain,
  nowMs: number,
): { left: number; width: number } {
  const span = domain.end - domain.start;
  const width = Math.min(100, Math.max(MIN_BAR_PCT, (nodeDurationMs(node, nowMs) / span) * 100));
  const left = Math.min(100 - width, Math.max(0, ((Date.parse(node.start) - domain.start) / span) * 100));
  return { left, width };
}

/** Position of an instant on the axis in percent, clamped to 0..100. */
export const percentAt = (ms: number, domain: TraceDomain): number =>
  Math.min(100, Math.max(0, ((ms - domain.start) / (domain.end - domain.start)) * 100));

/** `count + 1` evenly spaced axis ticks (offset ms from the left edge and percent), first at 0 and last at the right edge. */
export function axisTicks(domain: TraceDomain, count = 4): { offsetMs: number; pct: number }[] {
  const span = domain.end - domain.start;
  return Array.from({ length: count + 1 }, (_, i) => ({ offsetMs: (span * i) / count, pct: (i / count) * 100 }));
}

/**
 * The slowest step: the longest `step` node (children included; open ones run to `nowMs`), the earliest on a tie.
 * null with fewer than two steps (nothing to compare) or when the longest lasted no time.
 */
export function slowestStepId(nodes: readonly TraceNode[], nowMs: number): string | null {
  const steps = flattenNodes(nodes).filter((n) => n.kind === 'step');
  if (steps.length < 2) return null;
  let best: TraceNode | null = null;
  let bestMs = 0;
  for (const s of steps) {
    const ms = nodeDurationMs(s, nowMs);
    if (ms > bestMs) {
      best = s;
      bestMs = ms;
    }
  }
  return best?.id ?? null;
}

export interface FoldedSummary {
  /** Folded children (all levels). */
  count: number;
  /** Children still open. */
  open: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** USD of the priced children; null when none is priced. */
  costUsd: number | null;
}

/** What a folded parent shows about its children: how many, how many are open, summed tokens and cost; null without children. */
export function foldedSummary(node: Pick<TraceNode, 'children'>): FoldedSummary | null {
  const kids = flattenNodes(node.children);
  if (kids.length === 0) return null;
  let costUsd = 0;
  let priced = 0;
  const sum: FoldedSummary = {
    count: kids.length,
    open: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    costUsd: null,
  };
  for (const k of kids) {
    if (k.end === null) sum.open++;
    if (!k.effort) continue;
    sum.inputTokens += k.effort.inputTokens;
    sum.outputTokens += k.effort.outputTokens;
    sum.cacheReadTokens += k.effort.cacheReadTokens;
    if (k.effort.costUsd !== null) {
      costUsd += k.effort.costUsd;
      priced++;
    }
  }
  sum.costUsd = priced > 0 ? Math.round(costUsd * 10_000) / 10_000 : null;
  return sum;
}

/** True when the trace has anything to draw. */
export const hasTimedSteps = (nodes: readonly TraceNode[]): boolean => nodes.length > 0;

/** True while any node is open (the "now" line and the growing bar need a ticking clock). */
export const hasOpenNode = (nodes: readonly TraceNode[]): boolean => flattenNodes(nodes).some((n) => n.end === null);
