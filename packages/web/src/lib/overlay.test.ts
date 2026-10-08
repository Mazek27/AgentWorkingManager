import { describe, expect, it } from 'vitest';
import { OPEN_OVERLAY_SELECTOR, isOverlayOpen, topOverlay } from './overlay';

describe('OPEN_OVERLAY_SELECTOR', () => {
  it('matches open Radix dialogs, alert dialogs, listboxes, menus and native dialogs', () => {
    expect(OPEN_OVERLAY_SELECTOR.split(',')).toEqual([
      '[role="dialog"][data-state="open"]',
      '[role="alertdialog"][data-state="open"]',
      '[role="listbox"][data-state="open"]',
      '[role="menu"][data-state="open"]',
      'dialog[open]',
    ]);
  });
});

describe('isOverlayOpen', () => {
  it('queries the root with the overlay selector', () => {
    const seen: string[] = [];
    const root = (found: Element | null) => ({
      querySelector: (sel: string) => {
        seen.push(sel);
        return found;
      },
    });
    expect(isOverlayOpen(root(null) as unknown as ParentNode)).toBe(false);
    expect(isOverlayOpen(root({} as Element) as unknown as ParentNode)).toBe(true);
    expect(seen).toEqual([OPEN_OVERLAY_SELECTOR, OPEN_OVERLAY_SELECTOR]);
  });
});

describe('topOverlay', () => {
  it('returns the last open overlay in document order, or null', () => {
    const a = { id: 'a' } as unknown as HTMLElement;
    const b = { id: 'b' } as unknown as HTMLElement;
    const root = (list: HTMLElement[]) => ({
      querySelectorAll: (sel: string) => (sel === OPEN_OVERLAY_SELECTOR ? list : []),
    });
    expect(topOverlay(root([a, b]) as unknown as ParentNode)).toBe(b);
    expect(topOverlay(root([a]) as unknown as ParentNode)).toBe(a);
    expect(topOverlay(root([]) as unknown as ParentNode)).toBeNull();
  });
});
