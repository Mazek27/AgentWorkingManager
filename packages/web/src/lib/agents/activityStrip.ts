/** The window the activity strip covers: ticks older than this fall off the left edge. */
export const ACTIVITY_WINDOW_MS = 5 * 60_000;

export interface ActivityTick {
  /** 0 (oldest edge of the window) .. 1 (now). */
  pos: number;
  failed: boolean;
}

export interface ActivityStrip {
  ticks: ActivityTick[];
  total: number;
  failed: number;
}

/**
 * Tick positions of an agent's tool calls over the last `windowMs` before `now`: one tick per finished call, placed by
 * `at`, oldest first. Calls outside the window (or with an unparsable / future-skewed time) are dropped; a call a few
 * seconds ahead of the clock is clamped to now.
 */
export function activityStrip(
  calls: readonly { at: string; status: string }[],
  now: number,
  windowMs: number = ACTIVITY_WINDOW_MS,
): ActivityStrip {
  const ticks: ActivityTick[] = [];
  let failed = 0;
  for (const c of calls) {
    const t = Date.parse(c.at);
    if (!Number.isFinite(t)) continue;
    const age = now - t;
    if (age > windowMs) continue;
    const isFailed = c.status === 'error';
    if (isFailed) failed++;
    ticks.push({ pos: Math.min(1, Math.max(0, 1 - age / windowMs)), failed: isFailed });
  }
  ticks.sort((a, b) => a.pos - b.pos);
  return { ticks, total: ticks.length, failed };
}

/** Screen-reader / tooltip text of the strip, e.g. `3 tool calls in the last 5 minutes, 1 failed`. */
export function activityStripLabel(s: ActivityStrip, windowMs: number = ACTIVITY_WINDOW_MS): string {
  const minutes = Math.round(windowMs / 60_000);
  const span = `the last ${minutes === 1 ? 'minute' : `${minutes} minutes`}`;
  if (s.total === 0) return `No tool calls in ${span}`;
  const calls = `${s.total} tool ${s.total === 1 ? 'call' : 'calls'} in ${span}`;
  return s.failed > 0 ? `${calls}, ${s.failed} failed` : calls;
}
