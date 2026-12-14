import { describe, expect, it, vi } from 'vitest';
import { handlePreloadError } from './chunkReload';

describe('handlePreloadError', () => {
  it('reloads once, then not again within the window', () => {
    const reload = vi.fn();
    const m = new Map<string, string>();
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    const e = new Event('vite:preloadError', { cancelable: true });
    handlePreloadError(e, 100_000, reload, store);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
    handlePreloadError(new Event('vite:preloadError'), 105_000, reload, store);
    expect(reload).toHaveBeenCalledTimes(1);
    handlePreloadError(new Event('vite:preloadError'), 120_000, reload, store);
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
