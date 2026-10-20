import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MomentStepper, momentLabel } from './MomentStepper';

const from = new Date(2026, 9, 8, 0, 0).getTime();
const to = new Date(2026, 9, 9, 0, 0).getTime();
const render = (value: number) =>
  renderStatic(<MomentStepper fromMs={from} toMs={to} value={value} onChange={() => {}} />);

describe('MomentStepper', () => {
  it('formats the moment as local YYYY-MM-DD HH:mm', () => {
    expect(momentLabel(new Date(2026, 9, 8, 9, 5).getTime())).toBe('2026-10-08 09:05');
  });

  it('shows Now at the right end and disables Later only', () => {
    const html = render(to);
    expect(html).toContain('>Now<');
    expect(html).toMatch(/<button[^>]*aria-label="Later"[^>]*disabled=""/);
    expect(html).not.toMatch(/<button[^>]*aria-label="Earlier"[^>]*disabled=""/);
  });

  it('shows the timestamp mid window and disables Earlier at the left end', () => {
    const mid = new Date(2026, 9, 8, 12, 30).getTime();
    expect(render(mid)).toContain('2026-10-08 12:30');
    expect(render(from)).toMatch(/<button[^>]*aria-label="Earlier"[^>]*disabled=""/);
  });
});
