import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { pillOutline } from '@/test/referenceClasses';
import { Toggle, toggleVariants } from './Toggle';

describe('Toggle', () => {
  it('pill variant reproduces pillOutline exactly (both tones, both states)', () => {
    for (const tone of ['neutral', 'purple'] as const) {
      for (const pressed of [true, false])
        expect(toggleVariants({ variant: 'pill', tone, pressed })).toBe(pillOutline(pressed, tone));
    }
    expect(toggleVariants({ pressed: true })).toContain('bg-primary-btn');
  });

  it('mirrors pressed in aria-pressed / data-state', () => {
    const off = renderToStaticMarkup(<Toggle pressed={false}>Show archived</Toggle>);
    expect(off).toContain('aria-pressed="false"');
    expect(off).toContain('data-state="off"');
    expect(off).toContain('type="button"');
    expect(off).toContain('border-line-input');
    const on = renderToStaticMarkup(
      <Toggle pressed tone="purple">
        Needs input 2
      </Toggle>,
    );
    expect(on).toContain('aria-pressed="true"');
    expect(on).toContain('data-state="on"');
    expect(on).toContain('border-purple-border');
    expect(on).toContain('bg-purple-chip');
  });

  it('button variant greys when pressed; chip variant is the webhook status chip', () => {
    expect(toggleVariants({ variant: 'button', pressed: true })).toContain('bg-surface-muted font-semibold');
    expect(toggleVariants({ variant: 'button', pressed: false })).not.toContain('bg-surface-muted');
    expect(toggleVariants({ variant: 'button', pressed: false })).toContain('py-1.5');
    expect(toggleVariants({ variant: 'chip', pressed: true })).toContain(
      'border-primary-btn bg-primary-btn text-primary-btn-fg',
    );
    expect(toggleVariants({ variant: 'chip', pressed: false })).toContain(
      'border-line-input text-fg-body hover:bg-chip',
    );
  });
});
