import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { pillOutline } from '@/lib/ui';
import { OutlinePill } from './OutlinePill';

/** Transitional shim (WCR-11 deletes it with its test); the pill cases live in ui/Toggle. */
describe('OutlinePill (shim on Toggle)', () => {
  it('mirrors active in aria-pressed and switches to the purple tone', () => {
    const off = renderToStaticMarkup(<OutlinePill>Show archived</OutlinePill>);
    expect(off).toContain('aria-pressed="false"');
    expect(off).toContain(`class="${pillOutline(false)}"`);
    const on = renderToStaticMarkup(
      <OutlinePill active tone="purple" title="Only tasks with open questions">
        Needs input 2
      </OutlinePill>,
    );
    expect(on).toContain('aria-pressed="true"');
    expect(on).toContain(`class="${pillOutline(true, 'purple')}"`);
    expect(on).toContain('data-tip="Only tasks with open questions"');
    expect(on).not.toContain('title=');
  });
});
