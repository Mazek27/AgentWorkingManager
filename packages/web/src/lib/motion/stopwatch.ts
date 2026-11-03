/** Pure stopwatch state: time accumulates across pauses. `startedAt` (ms epoch) is set only while running. */
export interface StopwatchState {
  /** Epoch ms of the current run segment, null while paused / never started. */
  startedAt: number | null;
  /** Elapsed ms of the finished segments. */
  accumulatedMs: number;
}

export const INITIAL_STOPWATCH: StopwatchState = { startedAt: null, accumulatedMs: 0 };

/** Starts (or keeps) a run segment at `now`. */
export function startStopwatch(s: StopwatchState, now: number): StopwatchState {
  return s.startedAt === null ? { ...s, startedAt: now } : s;
}

/** Ends the current segment at `now` and adds it to the accumulated time. */
export function pauseStopwatch(s: StopwatchState, now: number): StopwatchState {
  if (s.startedAt === null) return s;
  return { startedAt: null, accumulatedMs: s.accumulatedMs + Math.max(0, now - s.startedAt) };
}

/** Total elapsed ms at `now` (never negative). */
export function stopwatchElapsed(s: StopwatchState, now: number): number {
  return s.accumulatedMs + (s.startedAt === null ? 0 : Math.max(0, now - s.startedAt));
}

/** The earliest of several start instants (ISO strings, epoch ms or Dates); null when none is valid. */
export function earliestStartedAt(values: ReadonlyArray<string | number | Date | null | undefined>): number | null {
  let best: number | null = null;
  for (const v of values) {
    if (v === null || v === undefined) continue;
    const t = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(v);
    if (Number.isFinite(t) && (best === null || t < best)) best = t;
  }
  return best;
}
