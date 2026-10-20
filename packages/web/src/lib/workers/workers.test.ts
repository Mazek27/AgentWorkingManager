import type { Worker, WorkerCurrentRun } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { maxAttempts, runsByTask, silentMinutes } from './workers';

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

describe('silentMinutes', () => {
  const run = (over = {}) => ({
    phase: 'agent' as const,
    phaseAt: ago(30),
    lastOutputAt: ago(2),
    outcome: null,
    ...over,
  });
  it('is null below the warn threshold, from lastOutputAt else phaseAt', () => {
    expect(silentMinutes(run(), NOW)).toBeNull();
    expect(silentMinutes(run({ lastOutputAt: ago(7) }), NOW)).toBe(7);
    expect(silentMinutes(run({ lastOutputAt: null }), NOW)).toBe(30);
  });
  it('never warns for waiting, paused or finished runs', () => {
    expect(silentMinutes(run({ phase: 'waiting', lastOutputAt: ago(60) }), NOW)).toBeNull();
    expect(silentMinutes(run({ phase: 'paused', lastOutputAt: ago(60) }), NOW)).toBeNull();
    expect(silentMinutes(run({ outcome: 'failed', lastOutputAt: ago(60) }), NOW)).toBeNull();
  });
});

describe('runsByTask / maxAttempts', () => {
  it('indexes the open runs by task id', () => {
    const cur = { id: 'r1', taskId: 't1' } as WorkerCurrentRun;
    const map = runsByTask([{ currentRun: cur }, { currentRun: null }] as unknown as Worker[]);
    expect([...map.keys()]).toEqual(['t1']);
    expect(runsByTask(undefined).size).toBe(0);
  });
  it('reads maxAttempts from the config, else the default', () => {
    expect(maxAttempts({ maxAttempts: 5 })).toBe(5);
    expect(maxAttempts({})).toBe(3);
  });
});
