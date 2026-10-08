import { useRef, useState } from 'react';
import type { RefObject } from 'react';

type FocusEventHandler = (event: Event) => void;

/** Records the focused element while it renders, i.e. before the dialog's content commits and autofocuses. */
function RememberFocus({ into }: { into: RefObject<HTMLElement | null> }) {
  useState(() => {
    const active = typeof document === 'undefined' ? null : document.activeElement;
    into.current = active instanceof HTMLElement && active !== document.body ? active : null;
    return null;
  });
  return null;
}

/**
 * Focus return like a native modal `<dialog>`: Radix returns focus to its `Trigger`, but most AWM dialogs open
 * without one (state, a hotkey, a `?new=1` URL), and focus would then fall to `<body>`. Render `remember` inside the
 * Radix `Content` (it mounts on every open) and spread `handlers` on it: on close the element that had focus before
 * opening gets it back, unless the caller's own `onCloseAutoFocus` prevented that.
 */
export function useReturnFocus(caller: { onCloseAutoFocus?: FocusEventHandler }) {
  const previous = useRef<HTMLElement | null>(null);
  return {
    remember: <RememberFocus into={previous} />,
    handlers: {
      onCloseAutoFocus: (event: Event) => {
        caller.onCloseAutoFocus?.(event);
        if (event.defaultPrevented) return;
        const el = previous.current;
        previous.current = null;
        if (el && el.isConnected) {
          event.preventDefault();
          el.focus({ preventScroll: true });
        }
      },
    },
  };
}
