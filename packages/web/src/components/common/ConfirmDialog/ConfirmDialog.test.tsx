import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from './ConfirmDialog';

describe('ConfirmDialog', () => {
  it('renders nothing in static markup (the AlertDialog portal mounts on the client), open or closed', () => {
    for (const open of [false, true]) {
      expect(
        renderToStaticMarkup(
          <ConfirmDialog open={open} onOpenChange={() => {}} title="Delete" confirmLabel="Delete" onConfirm={() => {}}>
            Sure?
          </ConfirmDialog>,
        ),
      ).toBe('');
    }
  });

  it('accepts a mutation (no reset during a static render)', () => {
    const reset = vi.fn();
    renderToStaticMarkup(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="Delete"
        confirmLabel="Delete"
        mutation={{ isPending: true, error: null, reset }}
        onConfirm={() => {}}
      >
        Sure?
      </ConfirmDialog>,
    );
    // Effects do not run in static rendering; the reset happens on the client when the dialog opens.
    expect(reset).not.toHaveBeenCalled();
  });
});
