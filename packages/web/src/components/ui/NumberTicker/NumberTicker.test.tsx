import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { columnRow, splitTicker, tickerDirection } from '@/lib/motion/ticker';
import { NumberTicker } from './NumberTicker';

describe('splitTicker', () => {
  it('keys digits from the right so the ones column keeps its identity', () => {
    const a = splitTicker(9, undefined, 'en-US');
    const b = splitTicker(10, undefined, 'en-US');
    expect(a).toEqual([{ kind: 'digit', key: 'd0', digit: 9 }]);
    expect(b).toEqual([
      { kind: 'digit', key: 'd1', digit: 1 },
      { kind: 'digit', key: 'd0', digit: 0 },
    ]);
  });

  it('keeps separators and currency as static parts', () => {
    const parts = splitTicker(1234.5, { style: 'currency', currency: 'USD' }, 'en-US');
    expect(parts.filter((p) => p.kind === 'digit')).toHaveLength(6);
    expect(parts.filter((p) => p.kind === 'static').map((p) => (p as { text: string }).text)).toEqual(['$', ',', '.']);
  });

  it('rolls 9 -> 0 on through the trailing 0 and picks a direction', () => {
    expect(tickerDirection(3, 5)).toBe('up');
    expect(tickerDirection(5, 3)).toBe('down');
    expect(columnRow(0, 9, 'up')).toBe(10);
    expect(columnRow(0, 9, 'down')).toBe(0);
    expect(columnRow(4, 2, 'up')).toBe(4);
  });
});

describe('NumberTicker', () => {
  it('renders the full value for screen readers and aria-hidden digit columns', () => {
    const html = renderToStaticMarkup(<NumberTicker value={1234} locale="en-US" />);
    expect(html).toContain('class="sr-only"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('>1,234<');
    expect(html).toContain('aria-hidden="true"');
    expect(html.match(/data-digit="/g)).toHaveLength(4);
    expect(html).toContain('data-digit="4"');
  });

  it('puts digit columns and static parts on one baseline', () => {
    const html = renderToStaticMarkup(<NumberTicker value={1} locale="en-US" />);
    expect(html).toContain('aria-hidden="true" class="inline-flex items-baseline"');
  });

  it('formats through Intl options', () => {
    const html = renderToStaticMarkup(
      <NumberTicker value={4.1} locale="en-US" format={{ style: 'currency', currency: 'USD' }} />,
    );
    expect(html).toContain('>$4.10<');
  });
});
