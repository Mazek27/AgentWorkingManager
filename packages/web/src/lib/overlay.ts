/**
 * Open overlays (dialogs, alert dialogs, open Select / menu popups). Radix renders them as portalled
 * `[role=...][data-state="open"]` elements; native `<dialog open>` is matched until WCR-11 removes the last one.
 * Used by `useHotkeys` (page shortcuts stay quiet while an overlay is open) and `copyText` (the fallback
 * textarea must sit inside the focus-trapped overlay).
 */
export const OPEN_OVERLAY_SELECTOR = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '[role="listbox"][data-state="open"]',
  '[role="menu"][data-state="open"]',
  'dialog[open]',
].join(',');

/** Whether any overlay is open under `root`. */
export function isOverlayOpen(root: Pick<ParentNode, 'querySelector'> = document): boolean {
  return root.querySelector(OPEN_OVERLAY_SELECTOR) !== null;
}

/** The topmost open overlay element (last in document order), or null. */
export function topOverlay(root: Pick<ParentNode, 'querySelectorAll'> = document): HTMLElement | null {
  const open = root.querySelectorAll<HTMLElement>(OPEN_OVERLAY_SELECTOR);
  return open.length > 0 ? (open[open.length - 1] ?? null) : null;
}
