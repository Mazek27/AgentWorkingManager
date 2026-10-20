import { describe, expect, it, vi } from 'vitest';
import { createOfflineStore, nextOfflineState, ONLINE } from './offline';

describe('nextOfflineState', () => {
  it('goes offline on a cached answer and keeps the oldest time', () => {
    const a = nextOfflineState(ONLINE, { kind: 'response', header: '2026-10-12T10:00:00.000Z' });
    expect(a).toEqual({ offline: true, since: '2026-10-12T10:00:00.000Z' });
    const b = nextOfflineState(a, { kind: 'response', header: '2026-10-12T11:00:00.000Z' });
    expect(b).toBe(a);
    expect(nextOfflineState(a, { kind: 'response', header: '2026-10-12T09:00:00.000Z' }).since).toBe(
      '2026-10-12T09:00:00.000Z',
    );
  });

  it('a network error marks offline without a time; a fresh answer ends it', () => {
    const off = nextOfflineState(ONLINE, { kind: 'networkError' });
    expect(off).toEqual({ offline: true, since: null });
    expect(nextOfflineState(off, { kind: 'response', header: null })).toBe(ONLINE);
    expect(nextOfflineState(ONLINE, { kind: 'response', header: null })).toBe(ONLINE);
  });

  it('ignores a bad time', () => {
    expect(nextOfflineState(ONLINE, { kind: 'response', header: 'nope' })).toEqual({ offline: true, since: null });
  });
});

describe('createOfflineStore', () => {
  it('notifies only on a change', () => {
    const store = createOfflineStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.report({ kind: 'response', header: null });
    expect(listener).not.toHaveBeenCalled();
    store.report({ kind: 'networkError' });
    store.report({ kind: 'networkError' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get().offline).toBe(true);
  });
});
