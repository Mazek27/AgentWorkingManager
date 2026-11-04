import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeHeight } from './observeHeight';

const element = (height: () => number) =>
  ({ getBoundingClientRect: () => ({ height: height() }) }) as unknown as Element;

describe('observeHeight', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports once and cleans up without ResizeObserver', () => {
    const seen: number[] = [];
    const stop = observeHeight(
      element(() => 120),
      (h) => seen.push(h),
    );
    expect(seen).toEqual([120]);
    expect(stop).not.toThrow();
  });

  it('reports at once, on every resize rounded up, and stops on cleanup', () => {
    let height = 100;
    let fire = () => {};
    const disconnect = vi.fn();
    const observe = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          fire = cb;
        }
        observe = observe;
        disconnect = disconnect;
      },
    );
    const el = element(() => height);
    const seen: number[] = [];
    const stop = observeHeight(el, (h) => seen.push(h));
    expect(observe).toHaveBeenCalledWith(el);
    height = 240.2;
    fire();
    expect(seen).toEqual([100, 241]);
    stop();
    expect(disconnect).toHaveBeenCalledOnce();
  });
});
