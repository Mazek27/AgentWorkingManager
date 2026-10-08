import { useEffect, useRef } from 'react';
import { isOverlayOpen } from '@/lib/overlay';
import { chordKey, shortcutKey } from '@/lib/shortcuts';

/** A handler returns `false` when it did not act (the key then keeps its default behaviour). */
export type HotkeyHandler = (e: KeyboardEvent, ctx: { dialogOpen: boolean }) => void | false;

/** Whether a dialog / overlay is open (`isOverlayOpen`, lib/overlay.ts). Alias kept until WCR-11. */
export const isDialogOpen = () => isOverlayOpen();

/**
 * Single-key shortcuts on `window` (see `shortcutKey` for what is ignored: typing in a field, Ctrl / Cmd / Alt).
 * While an overlay is open (a dialog, alert dialog or open Select / menu; see `isOverlayOpen`) only the keys listed
 * in `inDialog` fire (the overlay handles Esc itself). The latest `bindings` are used on every key press, so they
 * may be an inline object.
 *
 * `chords` are Ctrl / Cmd combinations keyed like `chordKey` (`'Ctrl+Enter'`); unlike plain keys they also fire
 * while typing in a field (Ctrl+Enter sends the Inbox answer from its textarea).
 */
export function useHotkeys(
  bindings: Record<string, HotkeyHandler>,
  { enabled = true, inDialog = [], chords = {} }: { enabled?: boolean; inDialog?: string[]; chords?: Record<string, HotkeyHandler> } = {},
): void {
  const latest = useRef({ bindings, inDialog, chords });
  latest.current = { bindings, inDialog, chords };

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const chord = chordKey(e);
      const key = chord ?? shortcutKey(e);
      if (key === null) return;
      const handler = chord ? latest.current.chords[chord] : latest.current.bindings[key];
      if (!handler) return;
      const dialogOpen = isDialogOpen();
      if (dialogOpen && !latest.current.inDialog.includes(key)) return;
      if (handler(e, { dialogOpen }) !== false) e.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}
