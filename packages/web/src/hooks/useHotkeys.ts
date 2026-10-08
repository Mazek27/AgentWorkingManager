import { useEffect, useRef } from 'react';
import { shortcutKey } from '../lib/shortcuts';

/** A handler returns `false` when it did not act (the key then keeps its default behaviour). */
export type HotkeyHandler = (e: KeyboardEvent, ctx: { dialogOpen: boolean }) => void | false;

export const isDialogOpen = () => document.querySelector('dialog[open]') !== null;

/**
 * Single-key shortcuts on `window` (see `shortcutKey` for what is ignored: typing in a field, Ctrl / Cmd / Alt).
 * While a `<dialog>` is open only the keys listed in `inDialog` fire (the dialog handles Esc natively). The
 * latest `bindings` are used on every key press, so they may be an inline object.
 */
export function useHotkeys(
  bindings: Record<string, HotkeyHandler>,
  { enabled = true, inDialog = [] }: { enabled?: boolean; inDialog?: string[] } = {},
): void {
  const latest = useRef({ bindings, inDialog });
  latest.current = { bindings, inDialog };

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const key = shortcutKey(e);
      if (key === null) return;
      const handler = latest.current.bindings[key];
      if (!handler) return;
      const dialogOpen = isDialogOpen();
      if (dialogOpen && !latest.current.inDialog.includes(key)) return;
      if (handler(e, { dialogOpen }) !== false) e.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}
