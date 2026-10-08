import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Modal } from './Modal';

/** Transitional shim on Dialog (WCR-11 deletes it with this test). */
describe('Modal (shim on Dialog)', () => {
  it('renders nothing in static markup, open or closed (the Radix portal mounts on the client)', () => {
    for (const open of [false, true]) {
      expect(
        renderToStaticMarkup(
          <Modal open={open} onClose={() => {}} title="New project">
            <p>form</p>
          </Modal>,
        ),
      ).toBe('');
    }
  });
});
