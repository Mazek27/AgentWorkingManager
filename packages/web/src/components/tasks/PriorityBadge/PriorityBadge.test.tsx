import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { PriorityBadge } from './PriorityBadge';

describe('PriorityBadge', () => {
  it('renders P0 solid red, P1 amber and P3 neutral ring (all square) with the label as tooltip', () => {
    const p0 = renderStatic(<PriorityBadge priority="p0" />);
    expect(p0).toContain('>P0<');
    expect(p0).toContain('rounded-[4px]');
    expect(p0).toContain('bg-red text-white');
    expect(p0).toContain('data-tip="Priority: Urgent"');
    expect(p0).toContain('aria-label="Priority: Urgent"');
    const p1 = renderStatic(<PriorityBadge priority="p1" />);
    expect(p1).toContain('>P1<');
    expect(p1).toContain('rounded-[4px]');
    const p3 = renderStatic(<PriorityBadge priority="p3" />);
    expect(p3).toContain('>P3<');
    expect(p3).toContain('rounded-[4px]');
    expect(p3).toContain('--color-line-input');
    expect(p3).toContain('text-muted');
    expect(p3).toContain('data-tip="Priority: Low"');
  });

  it('renders nothing for p2 (normal)', () => {
    expect(renderStatic(<PriorityBadge priority="p2" />)).toBe('');
  });
});
