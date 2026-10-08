import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { pillOutline } from '@/lib/ui';
import { OutlinePill } from './OutlinePill';


describe('OutlinePill', () => {
  it('mirrors active in aria-pressed and switches to the purple tone', () => {
    const off = renderToStaticMarkup(<OutlinePill>Show archived</OutlinePill>);
    expect(off).toContain('aria-pressed="false"');
    expect(off).toContain('rounded-full');
    expect(off).toContain('border-line-input');
    const on = renderToStaticMarkup(
      <OutlinePill active tone="purple">
        Needs input 2
      </OutlinePill>,
    );
    expect(on).toContain('aria-pressed="true"');
    expect(on).toContain('border-purple-border');
    expect(on).toContain('text-purple-text');
    expect(pillOutline(true)).toContain('bg-primary-btn');
  });
});
