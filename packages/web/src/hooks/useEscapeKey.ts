import { useEffect, useRef } from 'react';
import { isOverlayOpen } from '@/lib/browser/overlay';

/** Focus is in a text field, where Esc belongs to the field (the search box clears itself). */
function inTextField(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  return el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName.toUpperCase());
}

/**
 * Esc on `window` cancels the page's pending interaction (a Graph drag or pick, the pinned Timeline session). Quiet
 * while an overlay is open (it handles Esc itself) and while typing in a field. `onEscape` returns `false` when it
 * had nothing to cancel, and the key then keeps its default behaviour; the latest handler is used on every press.
 */
// biome-ignore lint/suspicious/noConfusingVoidType: `false` means "nothing to cancel", `void` means handled
export function useEscapeKey(onEscape: () => void | false): void {
  const latest = useRef(onEscape);
  latest.current = onEscape;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      if (inTextField(e.target) || isOverlayOpen()) return;
      if (latest.current() !== false) e.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
