import { useCallback, useMemo, useState } from 'react';

export interface Disclosure {
  open: boolean;
  onOpen(): void;
  onClose(): void;
  toggle(): void;
  setOpen(open: boolean): void;
  /** Spread on a Radix `Dialog` / `Sheet` / `Popover` root: `<Dialog {...d.dialogProps}>`. */
  dialogProps: { open: boolean; onOpenChange(open: boolean): void };
}

/** Open / closed state of a dialog, sheet or popover (replaces `const [open, setOpen] = useState(false)` + wiring). */
export function useDisclosure(initial = false): Disclosure {
  const [open, setOpen] = useState(initial);
  const onOpen = useCallback(() => setOpen(true), []);
  const onClose = useCallback(() => setOpen(false), []);
  const toggle = useCallback(() => setOpen((o) => !o), []);
  return useMemo(
    () => ({ open, onOpen, onClose, toggle, setOpen, dialogProps: { open, onOpenChange: setOpen } }),
    [open, onOpen, onClose, toggle],
  );
}
