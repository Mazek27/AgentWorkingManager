import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import {
  EMPTY_FLOW_TRACKER,
  type FlowChange,
  type FlowRow,
  type FlowSnapshotOptions,
  type FlowTracker,
  flowSnapshot,
  stepFlow,
} from '@/lib/agents/flowChanges';
import { resyncedAt } from '@/lib/live/resyncClock';

/** How long a `fail` / `stale` / `unstale` change counts as active (for the nodes' flash). */
export const FLASH_MS = 1_500;
const FLASH_KINDS = new Set<FlowChange['kind']>(['fail', 'stale', 'unstale']);

/**
 * Steps the change tracker on every tick and data change, and lists the changes that are playing now.
 * - `playing`: signal changes (spawn, finish, ask, answer) until `lifeMs(change)` passed; the signal layer draws them.
 * - `flashes`: the `fail` / `stale` / `unstale` changes of the last `FLASH_MS`; a node reads its own by `agentId`.
 * Under reduced motion nothing is listed (end state only), the tracker still advances.
 * A catch-up (the document became visible again, or the live connection came back and refetched everything) is passed
 * to the tracker, so what changed in the gap is not played as a burst.
 */
export function useFlowSignals(
  rows: readonly FlowRow[],
  {
    now,
    questionsKnown,
    lifeMs,
    callsOf,
  }: {
    now: number;
    questionsKnown: boolean;
    lifeMs: (c: FlowChange) => number;
    /** The agent's tool calls (nullish while not loaded / not fetched): feeds the `fail` change. */
    callsOf?: FlowSnapshotOptions['callsOf'];
  },
): { playing: FlowChange[]; flashes: FlowChange[] } {
  const reduced = useReducedMotion();
  const tracker = useRef<FlowTracker>(EMPTY_FLOW_TRACKER);
  const catchUpAt = useRef<number | null>(null);
  const lifeRef = useRef(lifeMs);
  lifeRef.current = lifeMs;
  const callsRef = useRef(callsOf);
  callsRef.current = callsOf;
  const [active, setActive] = useState<FlowChange[]>([]);

  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden) catchUpAt.current = Date.now();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  // On every tick and data change: the diff measures the gap between steps (see flowChanges.ts).
  useEffect(() => {
    const step = stepFlow(tracker.current, flowSnapshot(rows, { questionsKnown, callsOf: callsRef.current }), {
      now: Date.now(),
      hidden: document.hidden,
      catchUpAt: Math.max(catchUpAt.current ?? Number.NEGATIVE_INFINITY, resyncedAt() ?? Number.NEGATIVE_INFINITY),
    });
    tracker.current = step.tracker;
    if (reduced || step.changes.length === 0) return;
    const added = step.changes;
    setActive((cur) => [...cur, ...added]);
    for (const c of added) {
      const life = FLASH_KINDS.has(c.kind) ? FLASH_MS : lifeRef.current(c);
      setTimeout(() => setActive((cur) => cur.filter((x) => x.key !== c.key)), life + 100);
    }
  }, [rows, now, questionsKnown, reduced, callsOf]);

  return {
    playing: active.filter((c) => !FLASH_KINDS.has(c.kind)),
    flashes: active.filter((c) => FLASH_KINDS.has(c.kind)),
  };
}
