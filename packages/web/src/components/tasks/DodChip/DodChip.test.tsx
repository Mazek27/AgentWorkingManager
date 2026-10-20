import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DodChip } from './DodChip';

describe('DodChip', () => {
  it('is a neutral mono ring "DoD checked" when every item is confirmed, amber mono ring with the count otherwise, nothing without a check', () => {
    const checked = { checkedAt: '2026-10-08T00:00:00.000Z', items: [{ id: 'a', text: 'tests', confirmed: true }] };
    const partial = {
      checkedAt: '2026-10-08T00:00:00.000Z',
      items: [
        { id: 'a', text: 'tests', confirmed: true },
        { id: 'b', text: 'docs', confirmed: false },
      ],
    };
    const ok = renderToStaticMarkup(<DodChip check={checked as never} />);
    expect(ok).toContain('DoD checked');
    expect(ok).toContain('font-mono');
    expect(ok).toContain('bg-transparent');
    expect(ok).toContain('--color-line-input');
    expect(ok).not.toContain('bg-green-chip');
    const missing = renderToStaticMarkup(<DodChip check={partial as never} />);
    expect(missing).toContain('DoD 1/2');
    expect(missing).toContain('--color-amber-ring');
    expect(missing).toContain('docs');
    expect(renderToStaticMarkup(<DodChip check={null} />)).toBe('');
  });
});
