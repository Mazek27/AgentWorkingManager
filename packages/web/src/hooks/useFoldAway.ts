import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { COLLAPSE_MS } from '@/lib/motion';

/**
 * Fold-away of an answered Inbox row. While `answered` is true it waits `delayMs` (the check + label stay visible),
 * sets `gone` (the row `inert`s and collapses) and calls `onFold`, then calls `onGone` once the collapse finished
 * (immediately under reduced motion: no animation). Callbacks may change between renders.
 */
export function useFoldAway(answered: boolean, delayMs: number, onFold?: () => void, onGone?: () => void) {
  const reduced = useReducedMotion();
  const [gone, setGone] = useState(false);
  const cbs = useRef({ onFold, onGone });
  cbs.current = { onFold, onGone };
  useEffect(() => {
    if (!answered) return;
    let t2: ReturnType<typeof setTimeout> | undefined;
    const t1 = setTimeout(() => {
      setGone(true);
      cbs.current.onFold?.();
      if (reduced) cbs.current.onGone?.();
      else t2 = setTimeout(() => cbs.current.onGone?.(), COLLAPSE_MS);
    }, delayMs);
    return () => {
      clearTimeout(t1);
      if (t2) clearTimeout(t2);
    };
  }, [answered, delayMs, reduced]);
  return { gone, reduced };
}
