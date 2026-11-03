import { useEffect, useState } from 'react';
import { STOPWATCH_TICK_MS } from '@/lib/motion';

/**
 * Elapsed ms since `startedAt` (epoch ms or ISO string; null = not started -> 0).
 * While `running` it re-renders every 100 ms; when paused it freezes at the value of the last tick.
 */
export function useStopwatch(startedAt: number | string | null | undefined, running: boolean): number {
  const start =
    startedAt === null || startedAt === undefined
      ? null
      : typeof startedAt === 'number'
        ? startedAt
        : Date.parse(startedAt);
  const valid = start !== null && Number.isFinite(start);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running || !valid) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), STOPWATCH_TICK_MS);
    return () => clearInterval(id);
  }, [running, valid, start]);
  return valid ? Math.max(0, now - (start as number)) : 0;
}
