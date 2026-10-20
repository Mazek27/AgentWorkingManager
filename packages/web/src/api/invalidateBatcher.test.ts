import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvalidationBatcherOptions } from './invalidate';
import { createInvalidationBatcher, invalidateForEvent, keysForEvent } from './invalidate';
import { keys } from './keys';

const json = (key: readonly unknown[]) => JSON.stringify(key);

describe('keysForEvent', () => {
  it('is pure and matches what invalidateForEvent invalidates', () => {
    const ev = { type: 'task.changed', projectId: 'p', taskId: 't' } as const;
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    invalidateForEvent(qc, ev);
    expect(spy.mock.calls.map(([filters]) => filters?.queryKey)).toEqual(keysForEvent(ev));
    expect(keysForEvent(ev)).toEqual(keysForEvent(ev));
  });
});

describe('createInvalidationBatcher', () => {
  const setup = (options?: InvalidationBatcherOptions) => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    const batcher = createInvalidationBatcher(qc, options);
    const calls = () => spy.mock.calls.map(([filters]) => json(filters?.queryKey ?? []));
    return { spy, batcher, calls };
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a burst of events invalidates each key exactly once after the quiet window', () => {
    const { spy, batcher, calls } = setup({ delayMs: 150, maxWaitMs: 1000 });
    for (let i = 0; i < 300; i++) {
      batcher.push({ type: 'task.changed', projectId: 'p', taskId: `t${i % 3}` });
      batcher.push({ type: 'activity.added', projectId: 'p', taskId: `t${i % 3}` });
    }
    expect(spy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(149);
    expect(spy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    const all = calls();
    expect(new Set(all).size).toBe(all.length);
    expect(all).toContain(json(keys.metrics('p')));
    expect(all).toContain(json(keys.task('t0')));
    expect(all).toContain(json(keys.task('t2')));
    expect(all.filter((k) => k === json(keys.overview()))).toHaveLength(1);
    const n = spy.mock.calls.length;
    vi.advanceTimersByTime(5000);
    expect(spy.mock.calls.length).toBe(n);
  });

  it('every event within the window restarts the quiet period', () => {
    const { spy, batcher } = setup({ delayMs: 150, maxWaitMs: 1000 });
    batcher.push({ type: 'message.changed', projectId: 'p' });
    vi.advanceTimersByTime(100);
    batcher.push({ type: 'message.changed', projectId: 'p' });
    vi.advanceTimersByTime(100);
    expect(spy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('flushes at least once per maxWait under a continuous stream', () => {
    const { spy, batcher } = setup({ delayMs: 150, maxWaitMs: 1000 });
    for (let t = 0; t < 2500; t += 50) {
      batcher.push({ type: 'message.changed', projectId: 'p' });
      vi.advanceTimersByTime(50);
    }
    // Flushed at 1000 ms and 2000 ms although the stream never paused for 150 ms.
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('skips keys covered by a queued prefix key', () => {
    const { batcher, calls } = setup();
    batcher.push({ type: 'label.changed', projectId: 'p' }); // ['task'] (every task detail)
    batcher.push({ type: 'task.changed', projectId: 'p', taskId: 't' }); // ['task', 't']
    batcher.flush();
    const all = calls();
    expect(all).toContain(json(keys.taskDetails()));
    expect(all).not.toContain(json(keys.task('t')));
    expect(all.filter((k) => k === json(keys.tasks('p')))).toHaveLength(1);
  });

  it('dispose flushes the queue at once and ignores later events', () => {
    const { spy, batcher } = setup();
    batcher.push({ type: 'message.changed', projectId: 'p' }); // one key
    batcher.dispose();
    expect(spy).toHaveBeenCalledTimes(1);
    batcher.push({ type: 'message.changed', projectId: 'p' });
    vi.advanceTimersByTime(5000);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('clear drops the queue without invalidating', () => {
    const { spy, batcher } = setup();
    batcher.push({ type: 'template.changed', projectId: 'p' });
    batcher.clear();
    vi.advanceTimersByTime(5000);
    batcher.flush();
    expect(spy).not.toHaveBeenCalled();
  });
});
