import { type RefObject, useLayoutEffect, useRef } from 'react';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { MOTION_EASING } from '@/lib/motion';

const FLIP_MS = 380;

/** Vertical distances (previous minus next top) of the keys present in both maps; zero deltas left out. Pure. */
export function flipDeltas(prev: ReadonlyMap<string, number>, next: ReadonlyMap<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [key, top] of next) {
    const before = prev.get(key);
    if (before !== undefined && Math.abs(before - top) >= 1) out.set(key, before - top);
  }
  return out;
}

/**
 * FLIP for the children of `container` marked `data-flip="<key>"`: when the order (`orderKey`) changes, each moved
 * child is inverted to its old position and glides to the new one (Web Animations, 380 ms, affectUI easing).
 * Nothing under reduced motion or without `Element.animate`.
 */
export function useFlip(container: RefObject<HTMLElement | null>, orderKey: string): void {
  const reduced = useReducedMotion();
  const prev = useRef<Map<string, number>>(new Map());
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const els = Array.from(root.querySelectorAll<HTMLElement>('[data-flip]'));
    const next = new Map(els.map((el) => [el.dataset.flip as string, el.getBoundingClientRect().top]));
    if (!reduced) {
      const deltas = flipDeltas(prev.current, next);
      for (const el of els) {
        const dy = deltas.get(el.dataset.flip as string);
        if (dy === undefined || typeof el.animate !== 'function') continue;
        el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], {
          duration: FLIP_MS,
          easing: MOTION_EASING,
        });
      }
    }
    prev.current = next;
  }, [orderKey, reduced, container]);
}
